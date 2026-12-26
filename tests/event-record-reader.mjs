// AIR-782: the inert D1 Event reader (src/event-record-reader.js) on the REAL migrations 0001..0059 and the REAL shared publisher
// (src/event-record-store.js), offline scratch sqlite only. Nothing here touches production, R2 or a route.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {migratedD1} from './event-authority-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';
import * as Reader from '../src/event-record-reader.js';

const exec=(file,text)=>{const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const HEX=char=>char.repeat(64);
const world=(options={})=>{const file=migratedD1();const seen=[];const env={DB:d1Standin(file,{onQuery:text=>{seen.push(text);},onBatch:statements=>{seen.push(...statements.map(item=>item.text));},...options})};return {file,env,seen};};
const reverse13=ms=>String(9999999999999-ms).padStart(13,'0');
// An archive row as the future import tool will write it: the legacy `at` is both times, the sort key is the legacy key order.
const archive=(file,id,at,{type='watchlist',details={},refs=[]}={})=>{
 const ms=Date.parse(at),key=reverse13(ms)+'1'+id,q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
 const gen=HEX('a');
 exec(file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count,source_count)
  VALUES ((SELECT coalesce(max(seq),0)+1 FROM event_record),${q(id)},${q(type)},'archive',0,${q(at)},${q(at)},${q(key)},${q(gen)},0,${q(gen)},NULL,${q(JSON.stringify(details))},${refs.length},0);`
  +refs.map((ref,i)=>`INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,title,year) VALUES (${q(id)},${q(gen)},${q(ref.role??'added')},${i},'letterboxd',${q(ref.id)},${q(ref.title)},${ref.year??'NULL'});`).join('\n'));
 return key;
};
const live=(env,id,type='watchlist',extra={})=>Store.publishEvent(env,{id,type,occurredAt:'2026-12-05T10:00:00.000Z',details:{n:id},refs:[],...extra});
const drain=async(env,options={})=>{const ids=[],pages=[];let cursor=null;for(let i=0;i<50;i++){const page=await Reader.readEventFeed(env,{cursor,...options});pages.push(page);ids.push(...page.events.map(event=>event.id));cursor=page.cursor;if(!cursor)break;}return {ids,pages};};

// ---- empty and the schema probe (fail-closed, degraded, never a legacy fallback) ------------------------------------------------
{
 const {env}=world();
 const page=await Reader.readEventFeed(env);
 assert.deepEqual(page,{events:[],cursor:null,head:{seq:0}},'an empty table: no events, no cursor, head 0');
 assert.deepEqual(await Reader.readEventsAfter(env,{after:0}),{events:[],head:{seq:0},more:false});
 const absent={DB:d1Standin(migrated(58))};
 for(const call of [()=>Reader.readEventFeed(absent),()=>Reader.readEventsAfter(absent,{after:0}),()=>Reader.readFilmEvents(absent,{filmId:'film:1'}),()=>Reader.readEventRefs(absent,{id:'x'})])
  assert.equal(await code(call()),'event_authority_legacy','a database below the marker migration is the legacy route: every D1 reader refuses (hidden, never answered from D1)');
 const partial=migratedD1();exec(partial,'DROP TRIGGER event_ref_no_delete;');
 assert.equal(await code(Reader.readEventFeed({DB:d1Standin(partial)})),'event_record_unavailable','a partial schema is refused');
 assert.equal(await code(Reader.readEventFeed({})),'event_authority_legacy','no binding is no database: the legacy route, so the D1 reader refuses');
 assert.equal(await code(Reader.readEventFeed({DB:{prepare(){throw new Error('boom');},batch:async()=>{throw new Error('boom');}}})),'event_authority_unavailable','a failing database cannot prove the authority: explicit degraded error, never legacy');
}

// ---- no read writes -------------------------------------------------------------------------------------------------------------
{
 const {env,file,seen}=world();
 await live(env,'live-1');archive(file,'old-1','2026-11-01T00:00:00.000Z');
 const before=sql(file,"SELECT (SELECT count(*) FROM event_record) AS e,(SELECT count(*) FROM event_ref) AS r,(SELECT count(*) FROM event_legacy_key) AS k,(SELECT seq FROM sqlite_sequence WHERE name='event_record') AS s")[0];
 seen.length=0;
 await Reader.readEventFeed(env);await Reader.readEventsAfter(env,{after:0});await Reader.readEventRefs(env,{id:'live-1'});await Reader.readFilmEvents(env,{filmId:'film:9'});
 assert.ok(seen.length>0,'reads ran');assert.deepEqual(seen.filter(text=>!/^\s*SELECT/i.test(text)).map(text=>text.slice(0,80)),[],'every statement a read issues is a SELECT');
 assert.deepEqual(sql(file,"SELECT (SELECT count(*) FROM event_record) AS e,(SELECT count(*) FROM event_ref) AS r,(SELECT count(*) FROM event_legacy_key) AS k,(SELECT seq FROM sqlite_sequence WHERE name='event_record') AS s")[0],before,'no row and no seq changed');
}

// ---- order, equal times, keyset pagination without a gap or a duplicate ----------------------------------------------------------
{
 const {env,file}=world();
 // Archive rows: equal times tie by id ascending (the legacy key suffix); times older than every live row.
 const keys=[];
 for(let i=0;i<30;i++)keys.push(archive(file,'a'+String(i).padStart(2,'0'),i%3===0?'2026-10-01T00:00:00.000Z':`2026-10-0${1+(i%9)}T0${i%10}:00:00.000Z`));
 const published=[];
 for(let i=0;i<25;i++)published.push((await live(env,'l'+String(i).padStart(2,'0'),i%2?'epg':'watchlist')).id);
 const all=sql(file,'SELECT id FROM event_record ORDER BY sort_key').map(row=>row.id);
 assert.equal(all.length,55);
 const {ids,pages}=await drain(env);
 assert.deepEqual(ids,all,'the feed is the sort_key order, every row exactly once');
 assert.deepEqual(pages.map(page=>page.events.length),[20,20,15]);
 assert.equal(pages[2].cursor,null,'exhausted: no cursor');
 assert.ok(pages[0].cursor&&pages[1].cursor,'a non-final page carries a cursor');
 // Live rows precede archive rows; later seq first among equal live times.
 const live0=pages[0].events.filter(event=>event.seq!==undefined);
 assert.ok(live0.length>0);
 for(let i=1;i<live0.length;i++)assert.ok(live0[i-1].at>live0[i].at||(live0[i-1].at===live0[i].at&&live0[i-1].seq>live0[i].seq),'live: published_at desc, then seq desc');
 // Archive: legacy shape, no seq, `at` is the legacy time, and the id order at an equal time.
 const old=pages[2].events;
 assert.ok(old.every(event=>event.seq===undefined&&event.occurredAt===undefined&&event.at===sql(file,`SELECT published_at FROM event_record WHERE id='${event.id}'`)[0].published_at),'archive rows have no seq and no occurredAt');
 const equal=ids.filter(id=>id.startsWith('a')&&sql(file,`SELECT published_at FROM event_record WHERE id='${id}'`)[0].published_at==='2026-10-01T00:00:00.000Z');
 assert.deepEqual(equal,[...equal].sort(),'equal times: id ascending, exactly the legacy key order');
 // The head and the watermark are live only: archive rows are numbered above live ones here and must not move head.seq.
 archive(file,'a-late','2026-09-01T00:00:00.000Z');
 const head=(await Reader.readEventFeed(env)).head.seq;
 assert.equal(head,Math.max(...sql(file,"SELECT seq FROM event_record WHERE origin='live'").map(row=>row.seq)),'head.seq is over live rows only');
 // Type filter: same order, indexed by (type, sort_key), nothing of another type.
 const epg=await drain(env,{type:'epg'});
 assert.deepEqual(epg.ids,sql(file,"SELECT id FROM event_record WHERE type='epg' ORDER BY sort_key").map(row=>row.id));
 assert.equal(await code(Reader.readEventFeed(env,{type:'Bad Type'})),'invalid_type');
 // A smaller limit pages the same sequence.
 const small=await drain(env,{limit:7});
 assert.deepEqual(small.ids,sql(file,'SELECT id FROM event_record ORDER BY sort_key').map(row=>row.id));
 assert.equal(await code(Reader.readEventFeed(env,{limit:21})),'invalid_limit');
}

// ---- late arrival: a row that sorts before the cursor is never shown twice and one after it is not lost -------------------------------
{
 const {env,file}=world();
 archive(file,'m1','2026-06-02T00:00:00.000Z');archive(file,'m3','2026-06-04T00:00:00.000Z');
 const first=await Reader.readEventFeed(env,{limit:1});
 assert.deepEqual(first.events.map(event=>event.id),['m3']);
 archive(file,'m2','2026-06-03T00:00:00.000Z');   // imported late, sorts right after m3: still ahead of the cursor
 archive(file,'m4','2026-06-05T00:00:00.000Z');   // imported late, sorts BEFORE the cursor: the client's gap scan finds it, not this page
 const rest=await drain(env,{cursor:first.cursor});
 assert.deepEqual(rest.ids,['m2','m1'],'no duplicate and no row ahead of the cursor is lost');
 assert.deepEqual((await drain(env)).ids,['m4','m3','m2','m1'],'a fresh read from the first page sees the legacy order');
 // A live event published late (an old occurrence) is ordered by published_at, at the top.
 await live(env,'late-live','watchlist',{occurredAt:'2026-01-01T00:00:00.000Z'});
 assert.equal((await Reader.readEventFeed(env)).events[0].id,'late-live');
 assert.equal((await Reader.readEventFeed(env)).events[0].occurredAt,'2026-01-01T00:00:00.000Z');
 // ADR 0208 (amendment of 2026-12-26): a Producer outcome is dated by the outcome; its order in the feed and its stored row do not change.
 await live(env,'late-outcome','canonical_producer',{occurredAt:'2026-01-02T00:00:00.000Z'});
 const [late]=(await Reader.readEventFeed(env)).events;
 assert.deepEqual([late.id,late.at,late.occurredAt],['late-outcome','2026-01-02T00:00:00.000Z','2026-01-02T00:00:00.000Z']);
}

// ---- live catch-up (?after) -------------------------------------------------------------------------------------------------------
{
 const {env,file}=world();
 archive(file,'arch','2026-05-01T00:00:00.000Z');
 const a=await live(env,'x1'),b=await live(env,'x2'),c=await live(env,'x3');
 archive(file,'arch2','2026-05-02T00:00:00.000Z');
 const all=await Reader.readEventsAfter(env,{after:0});
 assert.deepEqual(all.events.map(event=>event.id),['x1','x2','x3'],'ascending, live only, archive rows never');
 assert.deepEqual(all.events.map(event=>event.seq),[a.seq,b.seq,c.seq]);
 assert.equal(all.head.seq,c.seq);assert.equal(all.more,false);
 assert.deepEqual((await Reader.readEventsAfter(env,{after:b.seq})).events.map(event=>event.id),['x3']);
 assert.deepEqual((await Reader.readEventsAfter(env,{after:c.seq})).events,[]);
 assert.deepEqual((await Reader.readEventsAfter(env,{after:9999})).events,[],'a watermark above head is empty, not an error');
 // More than a page: `more` and a contiguous ascending resume from the last returned seq.
 for(let i=0;i<24;i++)await live(env,'y'+i);
 const one=await Reader.readEventsAfter(env,{after:0});
 assert.equal(one.events.length,20);assert.equal(one.more,true);
 const two=await Reader.readEventsAfter(env,{after:one.events[19].seq});
 assert.equal(one.events.length+two.events.length,27);assert.equal(two.more,false);
 assert.equal(await code(Reader.readEventsAfter(env,{after:'-1'})),'invalid_cursor');
 assert.equal(await code(Reader.readEventsAfter(env,{after:'abc'})),'invalid_cursor');
}

// ---- children: typed, multi-role, bounded, continued without losing a fact -------------------------------------------------------------
{
 const {env,file}=world();
 exec(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:7',1,'2026-12-05T00:00:00.000Z'),('film:8',1,'2026-12-05T00:00:00.000Z')");
 const refs=[];
 for(let i=0;i<300;i++)refs.push({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:'id'+i,title:'Фильм '+i,year:2000+(i%20)});
 for(let i=0;i<3;i++)refs.push({role:'removed',ord:i,sourceKind:'letterboxd',sourceRef:'rm'+i,title:'Удалён '+i,year:null,rating:3.5,ratingObservedAt:'2026-12-01T00:00:00.000Z',explainedBy:['watched']});
 refs.push({role:'updated',ord:0,sourceKind:'tmdb',sourceRef:'603',title:'Matrix',year:1999,tmdb:'603',rating:4,previousRating:3,filmId:'film:7'});
 await live(env,'big','ratings',{refs});
 const page=await Reader.readEventFeed(env);
 const event=page.events[0];
 assert.equal(event.refs.length,Reader.CHILD_PAGE,'the first page of children is bounded');
 assert.deepEqual(event.refsMore,{role:'added',ord:249},'and names the exact primary-key position to continue from');
 assert.equal(event.refs[0].id,'id0');assert.equal(event.refs[0].title,'Фильм 0');assert.equal(event.type,'ratings');assert.equal(event.n,'big','stored details are flat on the event');
 // Continue to the end: every fact exactly once, in (role, ord) order, no dropped later role.
 const all=[...event.refs];let more=event.refsMore,rounds=0;
 while(more&&rounds++<10){const next=await Reader.readEventRefs(env,{id:'big',...more});all.push(...next.refs);more=next.more;}
 assert.equal(all.length,304);
 assert.deepEqual(all.map(ref=>ref.role+':'+ref.ord),sql(file,"SELECT role||':'||ord AS k FROM event_ref WHERE event_id='big' ORDER BY role,ord").map(row=>row.k),'complete and in key order');
 assert.equal(new Set(all.map(ref=>ref.role+':'+ref.ord)).size,304,'no duplicate');
 const removed=all.find(ref=>ref.role==='removed');
 assert.deepEqual([removed.rating,removed.ratingObservedAt,removed.explainedBy,removed.year],[3.5,'2026-12-01T00:00:00.000Z',['watched'],null]);
 const updated=all.find(ref=>ref.role==='updated');
 assert.deepEqual([updated.previousRating,updated.filmId,updated.sourceKind,updated.tmdb],[3,'film:7','tmdb','603']);
 // A set that fits in one page has no continuation; an unknown id is null; a bad position is refused.
 await live(env,'small','watchlist',{refs:[{role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'s',title:'S',year:1}]});
 assert.equal((await Reader.readEventFeed(env)).events[0].refsMore,undefined);
 assert.equal(await Reader.readEventRefs(env,{id:'nope'}),null);
 assert.equal(await code(Reader.readEventRefs(env,{id:'big',role:'Bad'})),'invalid_cursor');
 assert.equal(await code(Reader.readEventRefs(env,{id:'big',ord:-2})),'invalid_cursor');
 // A short child set (a damaged generation) is never served as if it were whole.
 exec(file,"DROP TRIGGER event_ref_no_delete;DELETE FROM event_ref WHERE event_id='small';CREATE TRIGGER event_ref_no_delete BEFORE DELETE ON event_ref BEGIN SELECT RAISE(ABORT, 'event_ref_no_delete'); END;");
 assert.equal(await code(Reader.readEventFeed(env)),'event_record_inconsistent','an incomplete generation is a fault, not a partial page');
}


// ---- review fixes: reserved fields, the complete capped legacy shape, continuation completeness -------------------------------------------------
{
 const {env,file}=world();
 // 1. Stored details can never set the reader's own fields: an archive row gains no seq / occurredAt / phase / refsMore.
 archive(file,'hostile','2026-03-01T00:00:00.000Z',{details:{seq:9999,occurredAt:'2030-01-01T00:00:00.000Z',refsMore:{role:'added',ord:99},phase:'final',id:'other',type:'x',at:'y',rev:7,refs:['z'],origin:'live',kept:'yes',nested:{a:1}}});
 const hostile=(await Reader.readEventFeed(env)).events.find(event=>event.id==='hostile');
 assert.equal(hostile.seq,undefined);assert.equal(hostile.occurredAt,undefined);assert.equal(hostile.refsMore,undefined);assert.equal(hostile.phase,undefined);
 assert.deepEqual([hostile.id,hostile.type,hostile.at,hostile.rev,hostile.refs],['hostile','watchlist','2026-03-01T00:00:00.000Z',0,[]]);
 assert.equal(hostile.origin,undefined);assert.equal(hostile.kept,'yes');assert.deepEqual(hostile.nested,{a:1},'non-reserved historical data is preserved');
 // The same on a live row: the stored values never replace the real seq, time or phase, and no continuation is invented.
 const published=await live(env,'hostile-live','watchlist',{details:{seq:1,occurredAt:'2001-01-01T00:00:00.000Z',refsMore:{role:'x',ord:1},phase:'final',n:5}});
 const liveEvent=(await Reader.readEventFeed(env)).events.find(event=>event.id==='hostile-live');
 assert.equal(liveEvent.seq,published.seq);assert.equal(liveEvent.occurredAt,'2026-12-05T10:00:00.000Z');assert.equal(liveEvent.phase,undefined);assert.equal(liveEvent.refsMore,undefined);assert.equal(liveEvent.n,5);
 // A non-object details value is kept whole, never dropped.
 archive(file,'array-details','2026-02-01T00:00:00.000Z',{details:[1,2,{a:3}]});
 archive(file,'scalar-details','2026-02-02T00:00:00.000Z',{details:'text'});
 const events=(await drain(env)).pages.flatMap(page=>page.events);
 assert.deepEqual(events.find(event=>event.id==='array-details').details,[1,2,{a:3}]);
 assert.equal(events.find(event=>event.id==='scalar-details').details,'text');
 // A real discovery phase is still served.
 await Store.publishEvent(env,{id:'hour-1',type:'discovery',occurredAt:'2026-12-05T11:00:00.000Z',phase:'provisional',details:{},refs:[],sources:[]});
 assert.equal((await Reader.readEventFeed(env)).events.find(event=>event.id==='hour-1').phase,'provisional');
}
{
 // 2. A legitimate capped slot Watchlist Event (100 added AND 100 removed) is complete on the first page, with no continuation.
 const {env}=world();
 const refs=[];
 for(let i=0;i<100;i++)refs.push({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:'a'+i,title:'A'+i,year:2000});
 for(let i=0;i<100;i++)refs.push({role:'removed',ord:i,sourceKind:'letterboxd',sourceRef:'r'+i,title:'R'+i,year:2001});
 await live(env,'slot-cap','watchlist',{refs});
 const event=(await Reader.readEventFeed(env)).events[0];
 assert.equal(event.refs.length,200);assert.equal(event.refsMore,undefined,'the complete existing capped shape needs no continuation');
 assert.equal(event.refs.filter(ref=>ref.role==='removed').length,100,'the removed group is on the first page');
 assert.ok(Reader.CHILD_PAGE>=200);
}
{
 // 3. Continuation proves completion against the declared cardinality: a damaged tail, a boundary and an extra row all fail explicitly.
 const damage=async(declaredRows,remove,{keepTrigger=true}={})=>{
  const {env,file}=world();
  const refs=[];for(let i=0;i<declaredRows;i++)refs.push({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:'k'+i,title:'K'+i,year:1});
  await live(env,'gen',  'watchlist',{refs});
  if(remove)exec(file,`DROP TRIGGER event_ref_no_delete;${remove};CREATE TRIGGER event_ref_no_delete BEFORE DELETE ON event_ref BEGIN SELECT RAISE(ABORT, 'event_ref_no_delete'); END;`);
  return {env,file};
 };
 // The reviewer's case: 300 declared, only the first page present. The feed returns refsMore, the continuation must fail, not report exhaustion.
 {
  const {env}=await damage(300,"DELETE FROM event_ref WHERE event_id='gen' AND ord>=250");
  assert.equal(await code(Reader.readEventFeed(env)),'event_record_inconsistent','the probe row finds a damaged tail already on the first page');
  assert.equal(await code(Reader.readEventRefs(env,{id:'gen',role:'added',ord:249})),'event_record_inconsistent','and a continuation never reports a damaged tail as exhausted');
 }
 // A damaged middle of the tail (declared 300, 49 missing).
 {
  const {env}=await damage(300,"DELETE FROM event_ref WHERE event_id='gen' AND ord>=251 AND ord<300");
  assert.equal(await code(Reader.readEventRefs(env,{id:'gen',role:'added',ord:249})),'event_record_inconsistent');
 }
 // A hole BEFORE the position changes the count, so a continuation from the right position still fails.
 {
  const {env}=await damage(300,"DELETE FROM event_ref WHERE event_id='gen' AND ord=10");
  assert.equal(await code(Reader.readEventRefs(env,{id:'gen',role:'added',ord:249})),'event_record_inconsistent');
 }
 // A valid generation continues to exactly its end, at the boundary sizes (the page, the page + 1, exactly two pages, one over).
 for(const size of [250,251,500,501]){
  const {env}=await damage(size,null);
  const first=(await Reader.readEventFeed(env)).events[0];
  const all=[...first.refs];let more=first.refsMore,rounds=0;
  while(more&&rounds++<5){const next=await Reader.readEventRefs(env,{id:'gen',...more});all.push(...next.refs);more=next.more;}
  assert.equal(all.length,size,'size '+size+' completes');assert.equal(more??null,null);
  assert.equal(size>250,first.refsMore!==undefined,'a continuation exists exactly when the set is larger than a page');
 }
 // Continuing from a position at the end of a complete set is an empty, valid end; from the start it is the whole set.
 {
  const {env}=await damage(3,null);
  assert.deepEqual(await Reader.readEventRefs(env,{id:'gen',role:'added',ord:2}),{refs:[],more:null});
  assert.equal((await Reader.readEventRefs(env,{id:'gen'})).refs.length,3);
  // A position that does not match the declared cardinality (a stale or forged position beyond the set) cannot pass: 3 before + 0 after = 3 is complete, but a position that leaves the sum short is refused.
  assert.equal(await code(Reader.readEventRefs(env,{id:'gen',role:'added',ord:0})),null,'a valid mid position adds up');
 }
 // A parent that declares zero children but holds one is a fault.
 {
  const {env,file}=await damage(0,null);
  const guard=sql(file,"SELECT sql FROM sqlite_master WHERE name='event_ref_insert_guard'")[0].sql;
  exec(file,"DROP TRIGGER event_ref_insert_guard;INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) SELECT id,gen,'added',0,'letterboxd','x' FROM event_record WHERE id='gen';"+guard+';');
  assert.equal(await code(Reader.readEventRefs(env,{id:'gen'})),'event_record_inconsistent');
 }
}


// ---- second re-review: the business `details` key, own-property copy, first-page blind spots ------------------------------------------------------
{
 const {env,file}=world();
 // A real-shaped Ratings body keeps its own `details` (including an explicit null and the fitPayload markers); reserved fields still cannot be set.
 const ratings={state:'finished',cause:null,coverage:{a:1},diary:null,removal:null,details:{added:[{id:'x',title:'X'}],updated:[],rated:[]},detailsDropped:false,seq:42,phase:'final'};
 archive(file,'ratings-arch','2026-03-05T00:00:00.000Z',{type:'ratings',details:ratings});
 archive(file,'ratings-null','2026-03-04T00:00:00.000Z',{type:'ratings',details:{state:'unknown',details:null,detailsDropped:true,contractDropped:true}});
 const live1=await live(env,'ratings-live','ratings',{details:{state:'finished',details:{added:[{id:'y'}]}}});
 const events=(await drain(env)).pages.flatMap(page=>page.events),byId=id=>events.find(event=>event.id===id);
 assert.deepEqual(byId('ratings-arch').details,{added:[{id:'x',title:'X'}],updated:[],rated:[]},'the nested business group survives');
 assert.equal(byId('ratings-arch').seq,undefined,'the observation field is still protected');assert.equal(byId('ratings-arch').phase,undefined);
 assert.ok(Object.prototype.hasOwnProperty.call(byId('ratings-null'),'details')&&byId('ratings-null').details===null,'an explicit null details is preserved');
 assert.equal(byId('ratings-null').detailsDropped,true);assert.equal(byId('ratings-null').contractDropped,true);
 assert.deepEqual(byId('ratings-live').details,{added:[{id:'y'}]});assert.equal(byId('ratings-live').seq,live1.seq);
 // A parsed JSON `__proto__` key is an own property and never the prototype: no inherited observation field appears.
 const hostile='{"__proto__":{"seq":999,"occurredAt":"2030-01-01T00:00:00.000Z","refsMore":{"role":"a","ord":1}},"kept":1}';
 exec(file,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,phase,details,child_count,source_count)
  VALUES ((SELECT max(seq)+1 FROM event_record),'proto-arch','watchlist','archive',0,'2026-03-03T00:00:00.000Z','2026-03-03T00:00:00.000Z','${reverse13(Date.parse('2026-03-03T00:00:00.000Z'))}1proto-arch','${HEX('b')}',0,'${HEX('b')}',NULL,'${hostile.replace(/'/g,"''")}',0,0);`);
 const proto=(await drain(env)).pages.flatMap(page=>page.events).find(event=>event.id==='proto-arch');
 assert.equal(Object.getPrototypeOf(proto),Object.prototype,'the prototype is untouched');
 assert.equal(proto.seq,undefined);assert.equal(proto.occurredAt,undefined);assert.equal(proto.refsMore,undefined);assert.equal(proto.kept,1);
 assert.ok(Object.prototype.hasOwnProperty.call(proto,'__proto__'),'the stored key is kept as data');
 // Non-object bodies still use the envelope.
 archive(file,'arr','2026-03-02T00:00:00.000Z',{details:[1]});
 assert.deepEqual((await drain(env)).pages.flatMap(page=>page.events).find(event=>event.id==='arr').details,[1]);
}
{
 const make=async size=>{
  const {env,file}=world();
  const refs=[];for(let i=0;i<size;i++)refs.push({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:'k'+i,title:'K'+i,year:1});
  await live(env,'gen','watchlist',{refs});
  return {env,file};
 };
 const withoutGuard=(file,text)=>{const guard=sql(file,"SELECT sql FROM sqlite_master WHERE name='event_ref_insert_guard'")[0].sql;exec(file,'DROP TRIGGER event_ref_insert_guard;'+text+';'+guard+';');};
 // Valid 0 / 250 / 251 through the feed: a continuation exactly above one page.
 for(const [size,more] of [[0,false],[1,false],[250,false],[251,true]]){
  const {env}=await make(size);
  const event=(await Reader.readEventFeed(env)).events[0];
  assert.equal(event.refs.length,Math.min(size,250));assert.equal(event.refsMore!==undefined,more,'size '+size);
 }
 // Declared zero, one child present: found through the FEED, not only through readEventRefs.
 {
  const {env,file}=await make(0);
  withoutGuard(file,"INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) SELECT id,gen,'added',0,'letterboxd','x' FROM event_record WHERE id='gen'");
  assert.equal(await code(Reader.readEventFeed(env)),'event_record_inconsistent','a damaged zero-count generation is not served as empty');
  assert.equal(await code(Reader.readEventFeed(env,{type:'watchlist'})),'event_record_inconsistent');
 }
 // Declared exactly one page (250), one extra row present: the probe finds it.
 {
  const {env,file}=await make(250);
  withoutGuard(file,"INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref) SELECT id,gen,'added',250,'letterboxd','extra' FROM event_record WHERE id='gen'");
  assert.equal(await code(Reader.readEventFeed(env)),'event_record_inconsistent','250 declared, 251 held: never a silent cut');
 }
 // Declared 251 but only the first page held (probe missing), and a short small set.
 {
  const {env,file}=await make(251);
  exec(file,`DROP TRIGGER event_ref_no_delete;DELETE FROM event_ref WHERE event_id='gen' AND ord=250;CREATE TRIGGER event_ref_no_delete BEFORE DELETE ON event_ref BEGIN SELECT RAISE(ABORT, 'event_ref_no_delete'); END;`);
  assert.equal(await code(Reader.readEventFeed(env)),'event_record_inconsistent');
 }
}

// ---- events of a film: indexed, distinct, keyset ---------------------------------------------------------------------------------------
{
 const {env,file}=world();
 exec(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:1',1,'2026-12-05T00:00:00.000Z'),('film:2',1,'2026-12-05T00:00:00.000Z')");
 const ref=(role,ord,filmId,over={})=>({role,ord,sourceKind:'film_id',sourceRef:filmId,title:'T'+filmId,year:2000,filmId,...over});
 // Two roles and two ordinals of the same film in ONE event: it counts once.
 await live(env,'e1','ratings',{refs:[ref('added',0,'film:1'),ref('updated',0,'film:1'),ref('added',1,'film:1',{sourceRef:'film:1-b'}),ref('added',2,'film:2')]});
 await live(env,'e2','watchlist',{refs:[ref('removed',0,'film:1')]});
 await live(env,'e3','watchlist',{refs:[ref('added',0,'film:2')]});
 archive(file,'old-film','2026-01-01T00:00:00.000Z',{refs:[{id:'x',title:'X',year:1}]});
 exec(file,"UPDATE event_ref SET film_id='film:1' WHERE event_id='old-film'");
 const events=await Reader.readFilmEvents(env,{filmId:'film:1'});
 assert.deepEqual(events.events.map(event=>event.id),['e2','e1','old-film'],'distinct events of the film, newest first, archive included');
 assert.equal(events.cursor,null);
 const paged=[];let cursor=null;
 do{const page=await Reader.readFilmEvents(env,{filmId:'film:1',cursor,limit:1});paged.push(...page.events.map(event=>event.id));cursor=page.cursor;}while(cursor);
 assert.deepEqual(paged,['e2','e1','old-film'],'the keyset continues after the dedup with no gap');
 assert.deepEqual((await Reader.readFilmEvents(env,{filmId:'film:9'})).events,[],'a film with no events');
 assert.equal(await code(Reader.readFilmEvents(env,{filmId:'tmdb:1'})),'invalid_film','only a canonical film.id names a film');
 // The event is served whole (all its references), not only the references of that film.
 assert.equal(events.events[1].refs.length,4);
 // Plans: the feed and the type page search sort_key, live head and after use the partial seq index, a film page uses the covering index.
 const plan=text=>{const result=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+text+';',encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout).split('\n').slice(1).join(' | ');};
 const feed=plan("SELECT seq FROM event_record WHERE sort_key > 'a' ORDER BY sort_key LIMIT 21");
 assert.match(feed,/sort_key/);assert.doesNotMatch(feed,/TEMP B-TREE/,feed);
 const typed=plan("SELECT seq FROM event_record WHERE type='epg' AND sort_key > 'a' ORDER BY sort_key LIMIT 21");
 assert.match(typed,/event_record_type_feed/);assert.doesNotMatch(typed,/TEMP B-TREE/,typed);
 const head=plan("SELECT max(seq) FROM event_record WHERE origin='live'");
 assert.match(head,/event_record_live_seq/,head);
 const after=plan("SELECT seq FROM event_record WHERE origin='live' AND seq > 1 AND seq <= 9 ORDER BY seq LIMIT 21");
 assert.match(after,/event_record_live_seq/);assert.doesNotMatch(after,/TEMP B-TREE/,after);
 const filmPlan=plan(Reader.FILM_EVENTS_SQL(true).replace(/\?/g,"'film:1'")+'21');
 assert.match(filmPlan,/event_ref_by_film/,filmPlan);assert.doesNotMatch(filmPlan,/SCAN event_record\b/,'the feed table is never scanned for a film page');
 const children=plan("SELECT role FROM event_ref WHERE event_id='big' AND gen='g' ORDER BY role,ord LIMIT 250");
 assert.doesNotMatch(children,/TEMP B-TREE|SCAN/,children);
 const continuation=plan("SELECT role FROM event_ref WHERE event_id='big' AND gen='g' AND (role,ord)>('added',249) ORDER BY role,ord LIMIT 251");
 assert.doesNotMatch(continuation,/TEMP B-TREE/,continuation);
}

// ---- titles: the injected canonical resolver by verified film_id, historical text as the fallback --------------------------------------
{
 const {env,file}=world();
 exec(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:1',1,'2026-12-05T00:00:00.000Z'),('film:2',1,'2026-12-05T00:00:00.000Z'),('film:3',1,'2026-12-05T00:00:00.000Z')");
 const ref=(ord,sourceRef,title,filmId=null)=>({role:'added',ord,sourceKind:filmId?'film_id':'letterboxd',sourceRef,title,year:1995,...(filmId?{filmId}:{})});
 await live(env,'t1','watchlist',{refs:[ref(0,'film:1','Outcast','film:1'),ref(1,'lb-2','Free text'),ref(2,'film:2','Same','film:2'),ref(3,'film:3','Gone','film:3')]});
 let asked=null;
 const titles=async ids=>{asked=ids;return new Map([['film:1',{title:'Эпидемия',year:1995}],['film:2',{title:'Same',year:1996}],['film:99',{title:'Not asked',year:1}]]);};
 const event=(await Reader.readEventFeed(env,{titles})).events[0];
 assert.deepEqual(asked.sort(),['film:1','film:2','film:3'],'the resolver is asked only for references with a verified film_id');
 assert.equal(event.refs[0].title,'Эпидемия');assert.equal(event.refs[0].snapshotTitle,'Outcast','the historical text stays visible as the snapshot');
 assert.equal(event.refs[1].title,'Free text','a source reference with no film_id is never resolved by name or id');
 assert.equal(event.refs[1].snapshotTitle,undefined);
 assert.equal(event.refs[2].title,'Same');assert.equal(event.refs[2].snapshotTitle,undefined,'an equal title adds nothing');assert.equal(event.refs[2].year,1996);
 assert.equal(event.refs[3].title,'Gone','an unavailable Film keeps the historical text');
 // The stored row is not rewritten by presentation.
 assert.equal(sql(file,"SELECT title FROM event_ref WHERE event_id='t1' AND ord=0")[0].title,'Outcast');
 // A failing or malformed resolver is presentation only: the page is served with the stored text.
 for(const broken of [async()=>{throw new Error('down');},async()=>({}),async()=>new Map([['film:1',{title:''}]]),'not a function']){
  const page=await Reader.readEventFeed(env,{titles:broken});
  assert.equal(page.events[0].refs[0].title,'Outcast');
 }
 // A later localization changes presentation at the next read and creates no event and no seq.
 const head=(await Reader.readEventFeed(env)).head.seq;
 await Reader.readEventFeed(env,{titles});
 assert.equal((await Reader.readEventFeed(env)).head.seq,head);
}

// ---- cursor -----------------------------------------------------------------------------------------------------------------------
{
 const key='9999998000000'+'0'+'9999999999999990';
 assert.equal(Reader.decodeEventCursor(Reader.encodeEventCursor(key)),key);
 assert.equal(Reader.decodeEventCursor(null),null);assert.equal(Reader.decodeEventCursor(''),null);
 for(const bad of ['!!','e30','eyJrIjoxfQ',Buffer.from('{"k":"short"}').toString('base64url'),Buffer.from('{"k":"'+key+'","x":1}').toString('base64url'),Buffer.from('nonsense').toString('base64url'),Buffer.from('{"s":1,"l":null}').toString('base64url')])
  assert.throws(()=>Reader.decodeEventCursor(bad),error=>error.code==='invalid_cursor',bad);
 const {env}=world();
 assert.equal(await code(Reader.readEventFeed(env,{cursor:'!!'})),'invalid_cursor');
}

// ---- the pre-switch reader never sees these rows ------------------------------------------------------------------------------------------
{
 const {env,file}=world();
 await live(env,'new-1');archive(file,'arch-1','2026-04-01T00:00:00.000Z');
 const {readPublicationSchema}=await import('../src/event-publication.js');
 assert.equal(await readPublicationSchema(env),'absent','AIR-800: a complete DROP of 0057 is proven absence; the D1 Event reader does not need the index');
 assert.equal(Number(sql(file,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='event_publication'")[0].n),0,'event_record rows are not in a retired 0057 index');
}

console.log('event-record-reader: ok');
