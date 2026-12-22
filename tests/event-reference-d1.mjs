import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-791 / ADR 0240 follow-up 4: reference and mutation compatibility (src/event-reference-d1.js) on the REAL migrations 0001..0059 and the REAL
// shared publisher (src/event-record-store.js), offline scratch sqlite only. The env has NO R2 bucket: any R2 access would throw. Nothing here
// touches production, a route or a legacy path.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migratedD1} from './event-authority-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';
import * as Ref from '../src/event-reference-d1.js';

const exec=(file,text)=>{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
const count=(file,table,where='1=1')=>Number(sql(file,`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n);
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const world=()=>{const file=migratedD1();const seen=[];const env={DB:d1Standin(file,{onQuery:text=>{seen.push(text);},onBatch:statements=>{seen.push(...statements.map(item=>item.text));}})};return {file,env,seen};};
const reverse13=ms=>String(9999999999999-ms).padStart(13,'0');
const itemsKey=(at,id)=>'events/items/'+reverse13(Date.parse(at))+'-'+id+'.json';
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const AT='2026-12-05T10:00:00.000Z';
const removedFilm=(ord,id,extra={})=>({role:'removed',ord,sourceKind:'letterboxd',sourceRef:id,title:'Фильм '+id,year:1999,...extra});
const watchlist=(over={})=>({id:'wl-1',type:'watchlist',occurredAt:AT,details:{total:10,baseline:false},refs:[{role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'new1',title:'Новый',year:2020},removedFilm(0,'a1'),removedFilm(1,'b2'),removedFilm(2,'c3')],...over});
// An ARCHIVE row as the future import tool will write it: a real admission digest, the legacy `at` as both times, the sort key of the legacy order, the alias key.
const archive=async (file,input,{alias=true}={})=>{
 const gen=await Store.admissionDigest(input),ms=Date.parse(input.occurredAt),key=reverse13(ms)+'1'+input.id,refs=input.refs||[];
 exec(file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count,source_count)
  VALUES ((SELECT coalesce(max(seq),0)+1 FROM event_record),${q(input.id)},${q(input.type)},'archive',0,${q(input.occurredAt)},${q(input.occurredAt)},${q(key)},${q(gen)},0,${q(gen)},${q(input.phase??null)},${q(JSON.stringify(input.details))},${refs.length},0);`
  +refs.map(ref=>`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,title,year,tmdb,rating,previous_rating,rating_observed_at,explained_by) VALUES (${q(input.id)},${q(gen)},${q(ref.role)},${ref.ord},${q(ref.sourceKind)},${q(ref.sourceRef)},${q(ref.title)},${ref.year??'NULL'},${q(ref.tmdb)},${ref.rating??'NULL'},NULL,${q(ref.ratingObservedAt)},NULL);`).join('\n')
  +(alias?`\nINSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES (${q(itemsKey(input.occurredAt,input.id))},${q(input.id)},'etag-1','${input.occurredAt}');`:''));
 return gen;
};
const readonlyStatements=seen=>seen.every(text=>/^\s*(SELECT|WITH)\b/i.test(text));

// ---- reference grammar: both historical key families, the 160-character legacy bound ---------------------------------------------
{
 const id160='i'.repeat(160),id120='p'.repeat(120);
 assert.deepEqual(Ref.parseEventRef(itemsKey(AT,'wl-1')),{family:'items',id:'wl-1',occurredAt:AT,legacyKey:itemsKey(AT,'wl-1')});
 assert.equal(Ref.parseEventRef(itemsKey(AT,id160)).id,id160,'the legacy reference parser accepts an id of 160 characters');
 assert.equal(Ref.parseEventRef(itemsKey(AT,id160+'x')),null,'161 characters is outside even the legacy grammar');
 assert.equal(Ref.parseEventRef('events/pub/'+id120+'.json').family,'pub');
 assert.equal(Ref.parseEventRef('events/pub/'+id120+'x.json'),null,'a live identity is at most 120 characters');
 assert.equal(Ref.parseEventRef('events/pub/a.b:c-d.json').id,'a.b:c-d','the pub family keeps its dotted grammar');
 for(const bad of ['','events/items/123-x.json','events/items/9999999999999-x.json'.replace('9999999999999','abcdefghijklm'),'events/other/x.json','events/items/'+reverse13(1)+'-a b.json',itemsKey(AT,'x')+'.bak',null,undefined,42])
  assert.equal(Ref.parseEventRef(bad),null,'invalid '+String(bad));
 assert.equal(Ref.parseEventRef('events/items/9999999999999-x.json').occurredAt,'1970-01-01T00:00:00.000Z','the reverse prefix decodes at the epoch edge');
}

// ---- resolution: pending alias, registered alias, direct id, derived, ambiguous, unavailable ------------------------------------
{
 const {env,file,seen}=world();
 const key=itemsKey(AT,'wl-1'),pubKey='events/pub/wl-1.json';
 // 1. A reference issued BEFORE any object or manifest row exists: pending, with the deterministic alias.
 const before=await Ref.resolveEventRef(env,key);
 assert.equal(before.status,'pending');assert.equal(before.id,'wl-1');assert.equal(before.alias,key);assert.equal(before.occurredAt,AT);
 assert.equal((await Ref.resolveEventRef(env,pubKey)).status,'pending');
 // 2. The first D1 publication registers that very key as the alias in its own batch: the reference now resolves, never stranded.
 await Store.publishEvent(env,watchlist());
 const after=await Ref.resolveEventRef(env,key);
 assert.deepEqual([after.status,after.via,after.id,after.type,after.origin],['resolved','legacy_key','wl-1','watchlist','live']);
 const direct=await Ref.resolveEventRef(env,pubKey);
 assert.deepEqual([direct.status,direct.via,direct.id],['resolved','id','wl-1'],'an events/pub/ key names the stable id directly');
 // 3. Resolution reads only: the statements it sent were all SELECTs, nothing was written, repaired or created.
 const rows=['event_record','event_ref','event_legacy_key','event_source'].map(table=>count(file,table));
 seen.length=0;
 await Ref.resolveEventRefs(env,[key,pubKey,itemsKey(AT,'nobody'),'not a key']);
 assert.ok(readonlyStatements(seen),'every statement of a resolution is a SELECT');
 assert.deepEqual(['event_record','event_ref','event_legacy_key','event_source'].map(table=>count(file,table)),rows);
 // 4. Mixed batch: order preserved, one answer per key, invalid keys answered without a read.
 const mixed=await Ref.resolveEventRefs(env,[key,'garbage',itemsKey(AT,'nobody'),key]);
 assert.deepEqual(mixed.map(item=>item.status),['resolved','invalid','pending','resolved']);
 // 5. An Event published WITHOUT an alias resolves by its derived key only; the same id at another time is ambiguous, not guessed.
 await Store.publishEvent(env,watchlist({id:'wl-2',occurredAt:'2026-12-04T09:00:00.000Z'}),{registerLegacyKey:false});
 assert.equal((await Ref.resolveEventRef(env,itemsKey('2026-12-04T09:00:00.000Z','wl-2'))).via,'derived');
 const other=await Ref.resolveEventRef(env,itemsKey('2026-12-04T09:00:01.000Z','wl-2'));
 assert.deepEqual([other.status,other.reason],['ambiguous','occurred_at']);
 // 6. An alias that names ANOTHER id than the key embeds is ambiguous (corrupt or conflicting), never resolved by guess.
 exec(file,`INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES (${q(itemsKey(AT,'ghost-id'))},'wl-1',NULL,NULL);`);
 const mismatch=await Ref.resolveEventRef(env,itemsKey(AT,'ghost-id'));
 assert.deepEqual([mismatch.status,mismatch.reason],['ambiguous','alias_identity']);
 // 7. More than one alias key for one id (the legacy store can hold several): each resolves to the same Event.
 exec(file,`INSERT INTO event_legacy_key (legacy_key,event_id,etag,uploaded_at) VALUES (${q(itemsKey('2026-12-05T10:00:05.000Z','wl-1'))},'wl-1','e2',NULL);`);
 assert.equal((await Ref.resolveEventRef(env,itemsKey('2026-12-05T10:00:05.000Z','wl-1'))).id,'wl-1');
 // 8. Fail-closed: an absent, partial or unreadable schema is the explicit degraded error, NEVER `pending`.
 assert.equal(await code(Ref.resolveEventRef({DB:d1Standin(migrated(58))},key)),'event_record_unavailable');
 const partial=migrated();exec(partial,'DROP TRIGGER event_ref_no_delete;');
 assert.equal(await code(Ref.resolveEventRef({DB:d1Standin(partial)},key)),'event_record_unavailable');
 assert.equal(await code(Ref.resolveEventRef({},key)),'event_record_unavailable');
 assert.equal(await code(Ref.resolveEventRef({DB:{prepare(){throw new Error('x');},batch:async()=>{throw new Error('x');}}},key)),'event_record_unavailable');
 assert.deepEqual((await Ref.resolveEventRefs({DB:d1Standin(migrated(58))},['garbage']))[0],{eventKey:'garbage',status:'invalid'},'an invalid key needs no database');
 // 9. More keys than one batch: chunked, every answer present and in order.
 const many=[];for(let i=0;i<60;i++)many.push(itemsKey(AT,'n'+i));
 const answers=await Ref.resolveEventRefs(env,many);
 assert.equal(answers.length,60);assert.ok(answers.every((item,i)=>item.id==='n'+i&&item.status==='pending'));
}

// ---- an ARCHIVE identity of 121 to 160 characters: resolved, replayed and mutated through the shared publisher --------------------
{
 const {env,file}=world();
 const id150='A'.repeat(150),at='2025-03-04T05:06:07.000Z';
 const input={id:id150,type:'watchlist',occurredAt:at,details:{total:5,baseline:false},refs:[removedFilm(0,'zz9'),removedFilm(1,'yy8')],sources:[]};
 const gen=await archive(file,input);
 const key=itemsKey(at,id150);
 const ref=await Ref.resolveEventRef(env,key);
 assert.deepEqual([ref.status,ref.via,ref.id.length,ref.origin],['resolved','legacy_key',150,'archive']);
 assert.equal(await code(Store.publishEvent(env,{...input,id:'L'.repeat(121)})),'event_invalid_id','a LIVE first publication stays within 120 characters');
 assert.equal(await code(Store.planEventInsert(env,{...input,id:'L'.repeat(121)})),'event_invalid_id');
 assert.equal(await code(Store.publishEvent(env,{...input,id:'L'.repeat(161)})),'event_invalid_id');
 // The lost acknowledgement: the original body of the imported identity replays (nothing written), also with a witness acknowledged on that no-op.
 exec(file,'CREATE TABLE pending_ack (k TEXT PRIMARY KEY, delivered INTEGER NOT NULL); INSERT INTO pending_ack VALUES (\'k1\',1);');
 const ack=await Store.publishEvent(env,input,{witness:[{statement:env.DB.prepare("UPDATE pending_ack SET delivered=1 WHERE k='k1'").bind(),changes:1}]});
 assert.equal(ack.outcome,'replayed');assert.equal(ack.gen,gen);assert.equal(count(file,'event_record'),1);
 // A rating reaches the archive identity by the rev CAS: no new row, no new seq, the legacy time and the alias are unchanged.
 const settled=await Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'zz9',rating:4.5,observedAt:'2026-12-06T00:00:00.000Z'});
 assert.deepEqual([settled.issue,settled.outcome],[null,'mutated']);
 const row=sql(file,`SELECT seq,rev,gen,rev_digest,occurred_at,published_at,origin FROM event_record WHERE id=${q(id150)}`)[0];
 assert.deepEqual([Number(row.seq),Number(row.rev),row.gen,row.origin,row.occurred_at,row.published_at],[1,1,gen,'archive',at,at]);
 assert.notEqual(row.rev_digest,gen);
 assert.equal(count(file,'event_legacy_key'),1);
 // The original body still replays after the revision (also the stale outcome of an older replay).
 assert.equal((await Store.publishEvent(env,input)).outcome,'replayed');
 // A flush that carries the value but not the metadata it was stamped with is a stale outcome: settled, nothing changes.
 const stale=await Store.publishEvent(env,{...input,refs:[removedFilm(0,'zz9',{rating:4.5}),removedFilm(1,'yy8')]});
 assert.equal(stale.outcome,'settled');assert.equal(stale.rev,1);
 const current=await Store.publishEvent(env,{...input,refs:[removedFilm(0,'zz9',{rating:4.5,ratingObservedAt:'2026-12-06T00:00:00.000Z'}),removedFilm(1,'yy8')]});
 assert.equal(current.outcome,'replayed','the current revision replays');
}

// ---- one removal reference: the removal queue's vocabulary ------------------------------------------------------------------------
{
 const {env,file}=world();
 const key=itemsKey(AT,'wl-1');
 // Unknown identity: not created, not repaired, `event_missing`: the writer retries.
 assert.deepEqual(await Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'a1',rating:4}),{issue:'event_missing',outcome:null,id:'wl-1'});
 assert.equal(count(file,'event_record'),0,'an unknown identity creates nothing');
 const first=await Store.publishEvent(env,watchlist());
 // A malformed or ambiguous reference and a wrong type are `event_identity`; a film that is not removed in the Event is `film_not_in_event`.
 assert.equal((await Ref.settleRemovalRefD1(env,{eventKey:'events/items/oops.json',filmId:'a1',rating:4})).issue,'event_identity');
 await Store.publishEvent(env,{id:'ratings-1',type:'ratings',occurredAt:AT,details:{state:'finished'},refs:[]});
 assert.equal((await Ref.settleRemovalRefD1(env,{eventKey:'events/pub/ratings-1.json',filmId:'a1',rating:4})).issue,'event_identity','only a watchlist Event is a removal Event');
 assert.equal((await Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'new1',rating:4})).issue,'film_not_in_event','an ADDED film is not a removal');
 assert.equal((await Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'nobody',rating:4})).issue,'film_not_in_event');
 // Invalid input is a programming error, not a queue state.
 for(const bad of [{filmId:'a1',rating:0},{filmId:'a1',rating:5.5},{filmId:'a1',rating:3.3},{filmId:'a1',rating:null},{filmId:'bad id',rating:4},{filmId:'',rating:4}])
  assert.equal(await code(Ref.settleRemovalRefD1(env,{eventKey:key,...bad})),'removal_ref_invalid');
 // The fill: by the pub key and the items key alike; value filled once, metadata filled with it; the reference as written is untouched.
 const stamp='2026-12-06T08:00:00.000Z';
 const done=await Ref.settleRemovalRefD1(env,{eventKey:'events/pub/wl-1.json',filmId:'a1',rating:3.5,observedAt:stamp});
 assert.deepEqual([done.issue,done.outcome],[null,'mutated']);
 const stored=await Store.readEvent(env,'wl-1');
 const a1=stored.refs.find(item=>item.source_ref==='a1');
 assert.deepEqual([a1.rating,a1.rating_observed_at,a1.title,a1.year,a1.role,Number(a1.ord)],[3.5,stamp,'Фильм a1',1999,'removed',0]);
 assert.equal(stored.refs.find(item=>item.source_ref==='b2').rating,null,'another film is untouched');
 assert.deepEqual([Number(stored.row.seq),Number(stored.row.rev),stored.row.published_at,stored.row.occurred_at],[first.seq,1,first.publishedAt,AT],'no new seq, published_at or announcement');
 assert.equal(count(file,'event_record'),2);assert.equal(count(file,'event_ref',"event_id='wl-1'"),4);
 // A second settle of the same film, even with ANOTHER value, keeps the stored one: never changed, never a conflict, never a second revision.
 for(const value of [3.5,5,1]){
  const again=await Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'a1',rating:value,observedAt:'2027-01-01T00:00:00.000Z'});
  assert.deepEqual([again.issue,again.outcome],[null,'kept']);
 }
 const kept=await Store.readEvent(env,'wl-1');
 assert.deepEqual([kept.refs.find(item=>item.source_ref==='a1').rating,kept.refs.find(item=>item.source_ref==='a1').rating_observed_at,Number(kept.row.rev)],[3.5,stamp,1]);
 // A rating without a valid stamp fills the value only; the metadata stays absent and is not invented.
 await Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'b2',rating:2,observedAt:'not a date'});
 const b2=(await Store.readEvent(env,'wl-1')).refs.find(item=>item.source_ref==='b2');
 assert.deepEqual([b2.rating,b2.rating_observed_at],[2,null]);
 // Frozen references and the admission body: the original body replays after both revisions (stale replay), the digest of admission never moved.
 assert.equal((await Store.publishEvent(env,watchlist())).outcome,'replayed');
 assert.equal(sql(file,"SELECT gen FROM event_record WHERE id='wl-1'")[0].gen,first.gen);
 // A different value for an already filled film through the PUBLISHER is a conflict (the value is never changed); the adapter never issues one.
 assert.equal(await code(Store.publishEvent(env,watchlist({refs:watchlist().refs.map(ref=>ref.sourceRef==='a1'?{...ref,rating:5}:ref)}))),'event_identity_conflict');
 // The same film listed twice (a real shape of a repeated removal): ONE settle fills EVERY copy in ONE revision, verified by readback, so the
 // single queue obligation is resolved only when both copies are rated; the next settle changes nothing.
 await Store.publishEvent(env,watchlist({id:'wl-dup',refs:[removedFilm(0,'d1'),removedFilm(1,'d1')]}));
 const dup=await Ref.settleRemovalRefD1(env,{eventKey:'events/pub/wl-dup.json',filmId:'d1',rating:4,observedAt:'2026-12-06T00:00:00.000Z'});
 assert.deepEqual([dup.issue,dup.outcome],[null,'mutated']);
 const dupState=await Store.readEvent(env,'wl-dup');
 assert.deepEqual(dupState.refs.map(item=>[item.rating,item.rating_observed_at]),[[4,'2026-12-06T00:00:00.000Z'],[4,'2026-12-06T00:00:00.000Z']]);
 assert.equal(Number(dupState.row.rev),1,'both copies in one revision');
 assert.deepEqual([(await Ref.settleRemovalRefD1(env,{eventKey:'events/pub/wl-dup.json',filmId:'d1',rating:4})).outcome],['kept']);
 assert.equal(count(file,'event_record'),3,'no second chronology');
}

// ---- the shared planner: metadata, evidence and frozen values, through BOTH entry points ------------------------------------------
{
 const STAMP='2026-12-06T00:00:00.000Z',OTHER='2026-12-07T00:00:00.000Z';
 const state=async (env,id)=>(await Store.readEvent(env,id)).refs.filter(item=>item.role==='removed').map(item=>[item.source_ref,item.rating,item.rating_observed_at]);
 for(const entry of ['settle','recent']){
  const {env,file}=world();
  const run=(eventKey,filmId,rating,observedAt)=>entry==='settle'?Ref.settleRemovalRefD1(env,{eventKey,filmId,rating,observedAt}):Ref.enrichRecentRemovalRatingsD1(env,{[filmId]:rating},observedAt);
  const key=id=>'events/pub/'+id+'.json';
  // A known value without its stamp (written by the legacy path): the stamp is filled, the value is not touched, also for the SAME confirmed value.
  await archive(file,{id:'p-'+entry,type:'watchlist',occurredAt:'2025-02-01T00:00:00.000Z',details:{total:1},refs:[removedFilm(0,'k1',{rating:4})],sources:[]});
  await run(key('p-'+entry),'k1',4,STAMP);
  assert.deepEqual(await state(env,'p-'+entry),[['k1',4,STAMP]],entry+': stamp filled for an unchanged confirmed value');
  // The same value under another stamp changes nothing; a different value is kept and gets no stamp it does not evidence.
  await run(key('p-'+entry),'k1',4,OTHER);
  await run(key('p-'+entry),'k1',2,OTHER);
  assert.deepEqual(await state(env,'p-'+entry),[['k1',4,STAMP]],entry+': stored value and stamp are frozen');
  assert.equal(Number((await Store.readEvent(env,'p-'+entry)).row.rev),1,entry+': one revision in total');
  // A conflicting stored value without a stamp: kept, and the observation of ANOTHER value is not recorded as its evidence.
  await archive(file,{id:'c-'+entry,type:'watchlist',occurredAt:'2025-03-01T00:00:00.000Z',details:{total:1},refs:[removedFilm(0,'k2',{rating:3})],sources:[]});
  await run(key('c-'+entry),'k2',5,STAMP);
  assert.deepEqual(await state(env,'c-'+entry),[['k2',3,null]],entry+': no invented evidence');
  // No evidence at all (an invalid stamp): the value is filled, the metadata stays absent; a later valid observation fills the stamp once.
  await archive(file,{id:'n-'+entry,type:'watchlist',occurredAt:'2025-04-01T00:00:00.000Z',details:{total:1},refs:[removedFilm(0,'k3')],sources:[]});
  await run(key('n-'+entry),'k3',2,'not a date');
  assert.deepEqual(await state(env,'n-'+entry),[['k3',2,null]]);
  await run(key('n-'+entry),'k3',2,STAMP);
  assert.deepEqual(await state(env,'n-'+entry),[['k3',2,STAMP]]);
  // Replay: the same observation again writes nothing; the original admission body still replays (frozen references).
  const before=Number((await Store.readEvent(env,'n-'+entry)).row.rev);
  await run(key('n-'+entry),'k3',2,STAMP);
  assert.equal(Number((await Store.readEvent(env,'n-'+entry)).row.rev),before);
  assert.equal(count(file,'event_record'),3);
 }
}

// ---- explainedBy: supplied once, frozen afterwards, never invented ---------------------------------------------------------------
{
 const {env,file}=world();
 const STAMP='2026-12-06T00:00:00.000Z';
 const explained=async id=>(await Store.readEvent(env,id)).refs.map(item=>[item.rating,item.rating_observed_at,item.explained_by]);
 await archive(file,{id:'e-1',type:'watchlist',occurredAt:'2025-09-01T00:00:00.000Z',details:{total:1},refs:[removedFilm(0,'m1')],sources:[]});
 const key='events/pub/e-1.json';
 // Absent explanation: nothing is invented (the recent-window adapter never receives one).
 await Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'m1',rating:4,observedAt:STAMP});
 assert.deepEqual(await explained('e-1'),[[4,STAMP,null]]);
 // A supplied explanation in the established shape (a list of watched/rated) is filled once, normalised (unknown words and duplicates dropped).
 const done=await Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'m1',rating:4,observedAt:STAMP,explainedBy:['rated','bogus','rated']});
 assert.deepEqual([done.issue,done.outcome],[null,'mutated']);
 assert.deepEqual(await explained('e-1'),[[4,STAMP,'["rated"]']]);
 // Frozen on replay and against a competing explanation or value: nothing changes, no second revision.
 for(const other of [['rated'],['watched'],['watched','rated'],'rated',[]])
  assert.equal((await Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'m1',rating:2,observedAt:'2026-12-09T00:00:00.000Z',explainedBy:other})).outcome,'kept');
 assert.deepEqual(await explained('e-1'),[[4,STAMP,'["rated"]']]);
 assert.equal(Number((await Store.readEvent(env,'e-1')).row.rev),2,'one revision for the stamped value, one for the explanation');
 // An explanation that is not the established shape is not stored.
 await archive(file,{id:'e-2',type:'watchlist',occurredAt:'2025-10-01T00:00:00.000Z',details:{total:1},refs:[removedFilm(0,'m2')],sources:[]});
 await Ref.settleRemovalRefD1(env,{eventKey:'events/pub/e-2.json',filmId:'m2',rating:3,observedAt:STAMP,explainedBy:'free text'});
 assert.deepEqual(await explained('e-2'),[[3,STAMP,null]]);
}

// ---- duplicates across archive and live, disjoint fills, a lost ack, and a competing writer ---------------------------------------
{
 const {env,file}=world();
 const STAMP='2026-12-06T00:00:00.000Z';
 // An archive Event listing a film twice with one copy already rated by the legacy path: the open copy is filled, the rated one kept and stamped.
 await archive(file,{id:'a-dup',type:'watchlist',occurredAt:'2025-05-01T00:00:00.000Z',details:{total:2},refs:[removedFilm(0,'x1',{rating:3}),removedFilm(1,'x1')],sources:[]});
 const settled=await Ref.settleRemovalRefD1(env,{eventKey:itemsKey('2025-05-01T00:00:00.000Z','a-dup'),filmId:'x1',rating:5,observedAt:STAMP});
 assert.deepEqual([settled.issue,settled.outcome],[null,'mutated']);
 assert.deepEqual((await Store.readEvent(env,'a-dup')).refs.map(item=>[item.rating,item.rating_observed_at]),[[3,null],[5,STAMP]],'the stored value stays, the open copy is filled; no stamp for a value the observation does not carry');
 // Disjoint films of one Event in one pass: both are filled in ONE revision.
 await archive(file,{id:'a-two',type:'watchlist',occurredAt:'2025-06-01T00:00:00.000Z',details:{total:2},refs:[removedFilm(0,'y1'),removedFilm(1,'y2')],sources:[]});
 const pass=await Ref.enrichRecentRemovalRatingsD1(env,{y1:4,y2:2},STAMP);
 assert.deepEqual([pass.enriched,pass.mutated],[1,1]);
 const two=await Store.readEvent(env,'a-two');
 assert.deepEqual([two.refs.map(item=>item.rating),Number(two.row.rev)],[[4,2],1]);
 // A lost acknowledgement: the writer applied the batch and the reply was lost; the retry replans against the stored state and settles without a second revision.
 let lose=true;
 const flaky={DB:d1Standin(file,{})};
 const realBatch=flaky.DB.batch.bind(flaky.DB);
 flaky.DB.batch=async statements=>{const out=await realBatch(statements);if(lose&&statements.some(item=>/UPDATE event_ref/i.test(item.text))){lose=false;throw new Error('network lost');}return out;};
 await archive(file,{id:'a-lost',type:'watchlist',occurredAt:'2025-07-01T00:00:00.000Z',details:{total:1},refs:[removedFilm(0,'z1')],sources:[]});
 const lost=await Ref.settleRemovalRefD1(flaky,{eventKey:itemsKey('2025-07-01T00:00:00.000Z','a-lost'),filmId:'z1',rating:4,observedAt:STAMP}).catch(error=>({thrown:error.message}));
 const again=await Ref.settleRemovalRefD1(flaky,{eventKey:itemsKey('2025-07-01T00:00:00.000Z','a-lost'),filmId:'z1',rating:4,observedAt:STAMP});
 assert.equal(again.issue,null);
 assert.deepEqual([Number((await Store.readEvent(env,'a-lost')).row.rev),(await Store.readEvent(env,'a-lost')).refs[0].rating],[1,4],'the lost ack left exactly one applied revision ('+JSON.stringify(lost)+')');
 // A competing writer fills the same film between the read and the write: the conflict is re-read and replanned (kept), not reported as an identity conflict.
 await archive(file,{id:'a-race',type:'watchlist',occurredAt:'2025-08-01T00:00:00.000Z',details:{total:1},refs:[removedFilm(0,'r1')],sources:[]});
 let raced=false;
 const racing={DB:d1Standin(file,{})};
 const raceBatch=racing.DB.batch.bind(racing.DB);
 racing.DB.batch=async statements=>{
  if(!raced&&statements.some(item=>/UPDATE event_ref/i.test(item.text))){raced=true;await Ref.settleRemovalRefD1(env,{eventKey:'events/pub/a-race.json',filmId:'r1',rating:2,observedAt:'2026-12-08T00:00:00.000Z'});}
  return raceBatch(statements);
 };
 const race=await Ref.settleRemovalRefD1(racing,{eventKey:'events/pub/a-race.json',filmId:'r1',rating:5,observedAt:STAMP});
 assert.equal(raced,true);
 assert.deepEqual([race.issue,(await Store.readEvent(env,'a-race')).refs[0].rating],[null,2],'the competing confirmed value wins and is kept');
 // A real identity conflict is still a refusal: a stored body that differs from what the publisher admits is not swallowed.
 assert.equal((await Ref.settleRemovalRefD1(env,{eventKey:'events/pub/not-there.json',filmId:'r1',rating:5})).issue,'event_missing');
}

// ---- concurrent writers converge by the rev compare-and-swap ---------------------------------------------------------------------
{
 const {env,file}=world();
 await Store.publishEvent(env,watchlist());
 const key=itemsKey(AT,'wl-1');
 const results=await Promise.all([
  Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'a1',rating:4}),
  Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'b2',rating:3}),
  Ref.settleRemovalRefD1(env,{eventKey:key,filmId:'c3',rating:5}),
 ]);
 assert.ok(results.every(item=>item.issue===null),'no writer is lost');
 const stored=await Store.readEvent(env,'wl-1');
 assert.deepEqual(stored.refs.filter(item=>item.role==='removed').map(item=>item.rating).sort(),[3,4,5]);
 assert.equal(Number(stored.row.rev),3,'three legitimate mutations, three revisions');
 assert.equal(count(file,'event_record'),1);
}

// ---- the recent window: D1 only, newest first, archive included, one failing Event never skips the rest ------------------------------
{
 const {env,file,seen}=world();
 // Three live and two archive Events; two of them hold the rated film.
 await Store.publishEvent(env,watchlist({id:'w-old',occurredAt:'2026-12-01T00:00:00.000Z'}));
 await archive(file,{id:'w-arch',type:'watchlist',occurredAt:'2025-01-01T00:00:00.000Z',details:{total:3},refs:[removedFilm(0,'a1'),removedFilm(1,'q7')],sources:[]});
 await Store.publishEvent(env,watchlist({id:'w-new',occurredAt:'2026-12-05T00:00:00.000Z'}));
 await Store.publishEvent(env,{id:'ratings-x',type:'ratings',occurredAt:AT,details:{},refs:[removedFilm(0,'a1')].map(ref=>({...ref,role:'added'}))});
 // An archive Event above the inline bound that holds the rated film (refused whole, never shortened), and a row whose revision digest does not reproduce (a fault).
 await archive(file,{id:'w-big',type:'watchlist',occurredAt:'2024-01-01T00:00:00.000Z',details:{note:'x'.repeat(100000)},refs:[removedFilm(0,'a1')],sources:[]});
 exec(file,"INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count,source_count) VALUES (9000,'w-bad','watchlist','archive',0,'2023-01-01T00:00:00.000Z','2023-01-01T00:00:00.000Z','"+reverse13(Date.parse('2023-01-01T00:00:00.000Z'))+"1w-bad','"+'b'.repeat(64)+"',0,'"+'b'.repeat(64)+"',NULL,'{}',0,0);");
 const none=await Ref.enrichRecentRemovalRatingsD1(env,{a1:0,b2:5.5,c3:3.3,q7:'',zz:null},'2026-12-06T00:00:00.000Z');
 assert.deepEqual(none,{scanned:0,enriched:0,mutated:0,replayed:0,settled:0,kept:0,conflicts:0,refused:0,contended:0,failed:0},'no confirmed rating: no read at all');
 seen.length=0;
 const summary=await Ref.enrichRecentRemovalRatingsD1(env,new Map([['a1',4],['q7',3.5],['unknown',5],['new1',5]]),'2026-12-06T00:00:00.000Z');
 assert.equal(summary.scanned,5,'five watchlist Events (the ratings Event is not one)');
 assert.equal(summary.enriched,3);assert.equal(summary.mutated,3);
 assert.equal(summary.refused,1,'the Event above the inline bound is refused whole, counted, and does not skip the rest');
 assert.equal(summary.failed,1,'a row that does not reproduce its digest is a counted fault, and the pass goes on');
 assert.ok(['event_record_unavailable','event_authority_legacy','event_authority_unavailable'].includes(await code(Promise.resolve(Ref.enrichRecentRemovalRatingsD1({},{a1:4})))),'a missing database is an explicit refusal');
 const rating=id=>sql(file,`SELECT source_ref,rating,rating_observed_at FROM event_ref WHERE event_id='${id}' AND role='removed' ORDER BY ord`);
 assert.deepEqual(rating('w-arch').map(item=>[item.source_ref,item.rating]),[['a1',4],['q7',3.5]],'the archive row is mutated in place');
 assert.deepEqual(rating('w-new').map(item=>[item.source_ref,item.rating]),[['a1',4],['b2',null],['c3',null]]);
 assert.equal(rating('w-new')[0].rating_observed_at,'2026-12-06T00:00:00.000Z');
 assert.equal(count(file,'event_ref',"event_id='ratings-x' AND rating IS NOT NULL"),0,'a non-watchlist Event is never rated');
 assert.equal(count(file,'event_ref',"role='added' AND rating IS NOT NULL"),0,'only a REMOVED film is rated; an added film with a rated id is not');
 assert.equal(Number(sql(file,"SELECT rev FROM event_record WHERE id='w-new'")[0].rev),1);
 assert.equal(count(file,'event_record'),6,'no Event was created');
 // A repeat finds nothing to do: no revision, no write (every film already rated, or not in the map).
 const writes=[];
 const quiet={DB:d1Standin(file,{onBatch:statements=>{writes.push(...statements.map(item=>item.text));}})};
 const again=await Ref.enrichRecentRemovalRatingsD1(quiet,{a1:4,q7:3.5},'2026-12-07T00:00:00.000Z');
 assert.deepEqual([again.enriched,again.mutated],[0,0]);
 assert.ok(writes.every(text=>/^\s*(SELECT|WITH)\b/i.test(text)),'an idle pass is read-only: '+writes.filter(text=>!/^\s*(SELECT|WITH)\b/i.test(text)).slice(0,1));
 assert.equal(Number(sql(file,"SELECT rev FROM event_record WHERE id='w-new'")[0].rev),1);
 // The window is a bound: `limit` newest only.
 const {env:env2,file:file2}=world();
 for(let i=0;i<5;i++)await Store.publishEvent(env2,watchlist({id:'e'+i,occurredAt:`2026-12-0${i+1}T00:00:00.000Z`}));
 const windowed=await Ref.enrichRecentRemovalRatingsD1(env2,{a1:4},null,{limit:2});
 assert.equal(windowed.scanned,2);
 assert.deepEqual(sql(file2,"SELECT event_id FROM event_ref WHERE rating IS NOT NULL ORDER BY event_id").map(item=>item.event_id),['e3','e4'],'the two NEWEST by the feed order');
 assert.equal(Number(sql(file2,"SELECT rating_observed_at IS NULL AS n FROM event_ref WHERE event_id='e4' AND source_ref='a1'")[0].n),1,'no stamp is invented');
}

// ---- Discovery replacement through the shared publisher ----------------------------------------------------------------------------
{
 const {env,file}=world();
 const hourAt='2026-12-05T09:00:00.000Z',id='discovery-hour-abcdefabcdef-20261205T09';
 const notice={id,type:'discovery',kind:'report_failed',at:hourAt,generation:'abcdefab',reason:'write_conflict',status:null};
 const provisional={id,type:'discovery',kind:'hour',at:hourAt,generation:'abcdefab',provisional:true,status:'idle',chunks:0,checked:0,added:0,remaining:null,queueEmpty:false,incomplete:false,error:null};
 const final={id,type:'discovery',kind:'hour',at:hourAt,generation:'abcdefab',status:'running',chunks:2,checked:10,added:1,remaining:5,queueEmpty:false,incomplete:false,error:null};
 const word=async event=>(await Ref.publishDiscoveryEventD1(env,event));
 const phase=()=>sql(file,`SELECT phase,rev FROM event_record WHERE id='${id}'`)[0];
 // The mapping: the phase from the kind, the payload as written without the envelope.
 const mapped=Ref.discoveryEventOfD1({...final,pub:2});
 assert.deepEqual([mapped.phase,mapped.occurredAt,mapped.refs,'pub' in mapped.details,'id' in mapped.details,mapped.details.kind],['final',hourAt,[],false,false,'hour']);
 assert.equal(Ref.discoveryEventOfD1(provisional).phase,'provisional');assert.equal(Ref.discoveryEventOfD1(notice).phase,'report_failed');
 assert.equal(Ref.discoveryEventOfD1({id:'discovery-work-x-20261205T090000Z',type:'discovery',kind:'resumed',at:hourAt,status:'running',remaining:3}).phase,null);
 // report_failed -> first publication, then replaced by the provisional hour report, then by the final one; each replacement is the SAME row (no new seq).
 assert.deepEqual(await word(notice),{result:'written',outcome:'published',code:null});
 const seq=Number(sql(file,`SELECT seq FROM event_record WHERE id='${id}'`)[0].seq);
 assert.deepEqual([(await word(notice)).result,(await word(notice)).outcome],['exists','replayed'],'a lost reply replays the notice');
 assert.equal((await word(provisional)).code,'discovery_provisional_not_admitted','the live path does not progress a notice to provisional');
 assert.deepEqual(phase(),{phase:'report_failed',rev:0});
 assert.deepEqual(await word(final),{result:'written',outcome:'mutated',code:null});
 assert.deepEqual(phase(),{phase:'final',rev:1});
 assert.equal(Number(sql(file,`SELECT seq FROM event_record WHERE id='${id}'`)[0].seq),seq);
 assert.equal(JSON.parse(sql(file,`SELECT details FROM event_record WHERE id='${id}'`)[0].details).chunks,2,'the replaced body is the final one');
 // Stale outcomes are settled no-ops: a notice or a provisional over a final, a second final, the ORIGINAL notice after later revisions.
 for(const stale of [notice,provisional,{...final,checked:99}])assert.equal((await word(stale)).result,stale===provisional?'exists':'exists');
 assert.deepEqual(phase(),{phase:'final',rev:1},'nothing moved');
 assert.equal(JSON.parse(sql(file,`SELECT details FROM event_record WHERE id='${id}'`)[0].details).checked,10);
 // Direct report_failed -> final, and provisional over a notice that was never replaced, on other hours.
 const hour2={...final,id:'discovery-hour-abcdefabcdef-20261205T10',at:'2026-12-05T10:00:00.000Z'};
 await word({...notice,id:hour2.id,at:hour2.at});assert.equal((await word(hour2)).outcome,'mutated');
 // ADR 0239 decision 6: the live adapter admits NO new provisional report and does not progress a notice to provisional (no row, no revision).
 const hour3={...provisional,id:'discovery-hour-abcdefabcdef-20261205T11',at:'2026-12-05T11:00:00.000Z'};
 const fresh=await word(hour3);
 assert.deepEqual([fresh.result,fresh.code],['failed','discovery_provisional_not_admitted']);
 assert.equal(count(file,'event_record',`id='${hour3.id}'`),0,'no fresh provisional row');
 await word({...notice,id:hour3.id,at:hour3.at});
 const progressed=await word(hour3);
 assert.equal(progressed.code,'discovery_provisional_not_admitted');
 assert.deepEqual(sql(file,`SELECT phase,rev FROM event_record WHERE id='${hour3.id}'`)[0],{phase:'report_failed',rev:0},'the notice did not move');
 assert.equal((await word({...hour3,provisional:undefined,status:'running',checked:2})).outcome,'mutated','the normal notice to final path stays');
 // A notice never replaces anything.
 assert.equal((await word({...notice,id:hour3.id,at:hour3.at})).outcome,'replayed','the original notice body replays');
 // HISTORICAL provisional (an imported archive row): replay and settled stay compatible, and provisional -> final is legal.
 const histAt='2025-03-01T09:00:00.000Z',histId='discovery-hour-abcdefabcdef-20250301T09';
 const hist={...provisional,id:histId,at:histAt};
 await archive(file,Ref.discoveryEventOfD1(hist));
 assert.deepEqual([(await word(hist)).outcome,(await word({...hist,checked:4})).outcome],['replayed','settled']);
 const histFinal=await word({...final,id:histId,at:histAt});
 assert.deepEqual([histFinal.result,histFinal.outcome],['written','mutated']);
 assert.equal(sql(file,`SELECT phase FROM event_record WHERE id='${histId}'`)[0].phase,'final');
 assert.equal((await word(hist)).outcome,'replayed','the original historical body replays after the final');
 // Another occurrence under the same id is a conflict (reported, never thrown, nothing committed).
 const moved=await word({...final,at:'2026-12-05T09:30:00.000Z'});
 assert.deepEqual([moved.result,moved.code],['failed','event_identity_conflict']);
 // A `resumed` start (no phase) is create-only: the same body replays, another body under its id is a conflict.
 const resumed={id:'discovery-work-abcdefabcdef-20261205T090000Z',type:'discovery',kind:'resumed',at:'2026-12-05T09:00:00.000Z',generation:'abcdefab',status:'running',remaining:7};
 assert.equal((await word(resumed)).outcome,'published');assert.equal((await word(resumed)).outcome,'replayed');
 assert.equal((await word({...resumed,remaining:8})).code,'event_identity_conflict');
 // Hostile or malformed input is `failed` with a code and never reaches the database.
 for(const bad of [null,[],{type:'epg',id:'x',at:hourAt},{type:'discovery',id:7,at:hourAt},{type:'discovery',id:'ok',at:'yesterday'}])
  assert.equal((await Ref.publishDiscoveryEventD1(env,bad)).result,'failed');
 const noDb=await Ref.publishDiscoveryEventD1({},final);
 assert.equal(noDb.result,'failed','no database is a reported failure, as the legacy writer returns `failed`');
 assert.ok(['event_record_unavailable','event_authority_legacy'].includes(noDb.code),'the shared publisher refuses before any write (AIR-796 authority gate)');
 assert.equal((await Ref.publishDiscoveryEventD1({DB:d1Standin(migrated(58))},final)).result,'failed','an absent schema never writes');
 assert.equal(count(file,'event_record',"type='discovery'"),5,'four hours (one historical) and one start, nothing else');
}

// ---- AIR-796: while the Events authority is not proven `d1`, every live adapter entry point refuses BEFORE reading or acknowledging ----------
{
 const STAMP='2026-12-06T00:00:00.000Z';
 const hourId='discovery-hour-abcdefabcdef-20261205T09';
 const report={id:hourId,type:'discovery',kind:'report_failed',at:'2026-12-05T09:00:00.000Z'};
 // Three non-authoritative worlds: the marker says `r2`, the marker table is absent (schema below 62), and the database cannot be read.
 const worlds={
  r2:()=>{const file=migrated();return {file,env:{DB:d1Standin(file)}};},
  absent:()=>{const file=migrated(61);return {file,env:{DB:d1Standin(file)}};},
  unreadable:()=>{const file=migrated();const real=d1Standin(file);return {file,env:{DB:{prepare:real.prepare.bind(real),batch:async()=>{throw new Error('D1_ERROR: unavailable');}}}};},
 };
 for(const [name,make] of Object.entries(worlds)){
  const {file,env}=make();
  // An archive Event whose removed reference is ALREADY rated and stamped: the no-op answer `issue: null` would authorise the queue acknowledgement.
  if(name!=='absent')await archive(file,{id:'pre-1',type:'watchlist',occurredAt:'2025-11-01T00:00:00.000Z',details:{total:1},refs:[removedFilm(0,'s1',{rating:4,ratingObservedAt:STAMP})],sources:[]});
  const before=name==='absent'?null:sql(file,"SELECT rev,rev_digest FROM event_record WHERE id='pre-1'")[0];
  const settle=await code(Ref.settleRemovalRefD1(env,{eventKey:'events/pub/pre-1.json',filmId:'s1',rating:4,observedAt:STAMP}));
  assert.ok(settle&&/^event_authority_|^event_record_/.test(settle),name+': an already settled reference is not acknowledged ('+settle+')');
  const recent=await code(Ref.enrichRecentRemovalRatingsD1(env,{s1:4},STAMP));
  assert.ok(recent&&/^event_authority_|^event_record_/.test(recent),name+': the recent window refuses ('+recent+')');
  const discovery=await Ref.publishDiscoveryEventD1(env,report);
  assert.equal(discovery.result,'failed',name+': Discovery writes nothing');
  if(before)assert.deepEqual(sql(file,"SELECT rev,rev_digest FROM event_record WHERE id='pre-1'")[0],before,name+': no mutation');
  assert.equal(count(file,'event_record',`id='${hourId}'`),0);
 }
 // The reference resolver stays a plain read for the pre-switch import and verification work (it needs no authority).
 {const {file,env}=worlds.r2();await archive(file,{id:'pre-2',type:'watchlist',occurredAt:'2025-11-02T00:00:00.000Z',details:{total:1},refs:[removedFilm(0,'s2')],sources:[]});
  assert.equal((await Ref.resolveEventRef(env,'events/pub/pre-2.json')).status,'resolved');}
}
console.log('event-reference-d1: ok');
