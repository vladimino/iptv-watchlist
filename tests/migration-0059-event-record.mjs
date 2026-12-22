import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-776: migration 0059 (inert D1-owned Event tables). Offline scratch sqlite only: refusals, untouched 0057, empty result, plans, bounds.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {migratedD1} from './event-authority-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/event-record-store.js';
import {d1Standin} from './d1-standin.mjs';

const M59=fs.readFileSync('migrations/0059_event_record.sql','utf8');
const run=(file,text)=>sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const result=run(file,text);if(result.status!==0)throw new Error(result.stderr);};
const dump=file=>{const result=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30});if(result.status!==0)throw new Error(result.stderr);return String(result.stdout);};
const version=file=>Number(sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const names=file=>sql(file,"SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(row=>row.name);
let copies=0;
const copyOf=file=>{const target=file.replace(/\.sqlite$/,'-c'+(copies++)+'.sqlite');fs.copyFileSync(file,target);return target;};

const v58=migrated(58);
assert.equal(version(v58),58);
const refuse=(file,label)=>{const before=dump(file);assert.notEqual(run(file,M59).status,0,label+' aborts');assert.equal(dump(file),before,label+' leaves the database unchanged');};
refuse(copyOf(migrated(57)),'version 57');
for(const [label,statement] of [
 ['missing contract','DELETE FROM schema_contract;'],
 ['missing 0057 table','DROP TABLE event_publication;'],
 ['missing Person marker','DROP TABLE canonical_person_authority;'],
 ['name taken',"CREATE TABLE event_record (x INTEGER);"],
 ['index name taken','CREATE INDEX event_ref_by_film ON film (updated_at);'],
 ['version 59 already','UPDATE schema_contract SET version=59 WHERE id=1;'],
]){const file=copyOf(v58);exec(file,statement);refuse(file,label);}

// Inert and additive: only the new objects and the version; 0057 and every existing row are untouched.
const before=names(v58);
const full=copyOf(v58);
exec(full,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:1',1,'2026-12-05T00:00:00.000Z')");
const rowsBefore=sql(full,'SELECT * FROM film');
const pubSql=sql(full,"SELECT sql FROM sqlite_master WHERE name LIKE 'event_publication%' ORDER BY name");
exec(full,M59);
assert.equal(version(full),59);
assert.deepEqual(names(full).filter(name=>!before.includes(name)),[
 'event_assert','event_assert_insert','event_legacy_key','event_legacy_key_insert_guard','event_legacy_key_no_delete','event_legacy_key_no_update','event_record',
 'event_record_insert_guard','event_record_live_seq','event_record_no_delete','event_record_type_feed','event_record_update_guard','event_ref','event_ref_by_film',
 'event_ref_insert_guard','event_ref_no_delete','event_ref_update_guard','event_source','event_source_by_ref','event_source_insert_guard','event_source_no_delete',
 'event_source_no_update',
]);
assert.deepEqual(before.filter(name=>!names(full).includes(name)),[],'nothing removed');
assert.deepEqual(sql(full,"SELECT sql FROM sqlite_master WHERE name LIKE 'event_publication%' ORDER BY name"),pubSql,'0057 objects are byte-identical');
assert.deepEqual(sql(full,'SELECT * FROM film'),rowsBefore);
for(const table of ['event_record','event_ref','event_source','event_legacy_key','event_assert'])assert.equal(Number(sql(full,`SELECT COUNT(*) AS n FROM ${table}`)[0].n),0,table+' is empty');
assert.equal(Number(sql(full,"SELECT COUNT(*) AS n FROM sqlite_sequence WHERE name='event_record'")[0].n),0,'no seq consumed');
assert.notEqual(run(full,"UPDATE schema_contract SET version=58 WHERE id=1;").status,0,'no downgrade');
refuse(copyOf(full),'second apply');
assert.equal(await Store.readEventRecordSchema({DB:d1Standin(full)}),'active');
assert.equal(await Store.readEventRecordSchema({DB:d1Standin(v58)}),'absent');

// The existing 0057 reader probe is unaffected by the new objects (legacy paths keep working, applied or not).
const Publication=await import('../src/event-publication.js');
assert.equal(await Publication.readPublicationSchema({DB:d1Standin(full)}),'active');
assert.equal(await Publication.readPublicationSchema({DB:d1Standin(migrated(56))}),'absent');

// ---- Query plans on the real schema (an empty table distinguishes access paths, not cost) --------------------------------
const plan=(file,query)=>{const result=run(file,'EXPLAIN QUERY PLAN '+query+';');if(result.status!==0)throw new Error(result.stderr);return String(result.stdout).split('\n').map(line=>line.replace(/^[|`\\\-\s]+/,'')).filter(line=>line&&line!=='QUERY PLAN').join(' ; ');};
const db=full;
const feed=plan(db,"SELECT * FROM event_record WHERE sort_key>'x' ORDER BY sort_key LIMIT 20");
assert.match(feed,/SEARCH event_record USING INDEX sqlite_autoindex_event_record_\d+ \(sort_key>\?\)/);assert.doesNotMatch(feed,/TEMP B-TREE|SCAN/);
const typed=plan(db,"SELECT * FROM event_record WHERE type='watchlist' AND sort_key>'x' ORDER BY sort_key LIMIT 20");
assert.match(typed,/USING INDEX event_record_type_feed \(type=\? AND sort_key>\?\)/);assert.doesNotMatch(typed,/TEMP B-TREE/);
assert.match(plan(db,"SELECT max(seq) FROM event_record WHERE origin='live'"),/event_record_live_seq|PRIMARY KEY/);
const after=plan(db,"SELECT * FROM event_record WHERE origin='live' AND seq>5 ORDER BY seq LIMIT 100");
assert.match(after,/event_record_live_seq|INTEGER PRIMARY KEY \(rowid>\?\)/);assert.doesNotMatch(after,/TEMP B-TREE/);
const byId=plan(db,"SELECT * FROM event_record WHERE id='x'");assert.match(byId,/SEARCH event_record USING INDEX sqlite_autoindex_event_record_\d+ \(id=\?\)/);
const children=plan(db,"SELECT * FROM event_ref WHERE event_id='x' AND gen='g' AND ord<100 ORDER BY role,ord");
assert.match(children,/SEARCH event_ref USING PRIMARY KEY \(event_id=\? AND gen=\?\)|SEARCH event_ref USING PRIMARY KEY/);
const filmPage=plan(db,"SELECT e.id,e.sort_key FROM (SELECT DISTINCT event_id,gen FROM event_ref WHERE film_id='film:1') r JOIN event_record e ON e.id=r.event_id AND e.gen=r.gen WHERE e.sort_key>'x' ORDER BY e.sort_key LIMIT 20");
assert.match(filmPage,/COVERING INDEX event_ref_by_film \(film_id=\?\)/);
assert.match(filmPage,/SEARCH e USING INDEX sqlite_autoindex_event_record_\d+ \(id=\?\)/);
// The film page sorts that film's references (a measurement gate, never the feed): the temp B-tree is bounded by that film's Events only.
assert.doesNotMatch(plan(db,"SELECT id FROM event_record ORDER BY sort_key LIMIT 20"),/TEMP B-TREE/);
const bySource=plan(db,"SELECT event_id FROM event_source WHERE kind='run' AND ref='r1'");assert.match(bySource,/COVERING INDEX event_source_by_ref \(kind=\? AND ref=\?\)/);
const sourcesOf=plan(db,"SELECT kind,ord,ref FROM event_source WHERE event_id='x' AND gen='g'");assert.match(sourcesOf,/PRIMARY KEY \(event_id=\? AND gen=\?\)/);
const legacy=plan(db,"SELECT event_id FROM event_legacy_key WHERE legacy_key='events/items/x.json'");assert.match(legacy,/PRIMARY KEY|autoindex/);
const filmIndex=plan(db,"SELECT event_id,gen FROM event_ref WHERE film_id='film:1' AND event_id>'a'");assert.match(filmIndex,/event_ref_by_film/);

// ---- Bounds on the real schema --------------------------------------------------------------------------------------------
// Bound parameters: 13 per child row, REFS_PER_STATEMENT rows per statement, under the 100 D1 allows; the statement text is far below 100,000 bytes.
assert.equal(Store.REF_COLUMNS,14,'the column count the statements bind');
assert.ok(Store.REF_COLUMNS*Store.REFS_PER_STATEMENT<=100);
assert.ok(Store.REF_COLUMNS*(Store.REFS_PER_STATEMENT+1)>100,'the statement is as full as the parameter limit allows');
// AIR-796: the publisher runs only under the Events authority `d1` (migration 0061), so the transport-bound proof uses the full chain with the marker switched.
const bound=migratedD1();
const world=d1Standin(bound,{maxBinds:100});
const env={DB:world};
const many=Array.from({length:Store.INLINE_MAX_REFS},(_,i)=>({role:i%2?'added':'removed',ord:Math.floor(i/2),sourceKind:'letterboxd',sourceRef:'r'+i,title:'Ж'.repeat(200),tmdb:'9'.repeat(20),ratingObservedAt:'😀'.repeat(40)}));
const out=await Store.publishEvent(env,{id:'bound-1',type:'watchlist',occurredAt:'2026-12-05T10:00:00Z',details:{n:many.length},refs:many});
assert.equal(out.outcome,'published');
assert.equal(Number(sql(bound,"SELECT COUNT(*) AS n FROM event_ref WHERE event_id='bound-1'")[0].n),Store.INLINE_MAX_REFS);
const statementBytes=Math.max(...[...Array(Store.REFS_PER_STATEMENT)].map(()=>Buffer.byteLength('INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,title,year,tmdb,rating,rating_observed_at,explained_by,film_id) VALUES '+Array(Store.REFS_PER_STATEMENT).fill('(?,?,?,?,?,?,?,?,?,?,?,?,?)').join(','))));
assert.ok(statementBytes<100000);
// Row size: one child row of the largest caps is far below the 2,000,000 byte row limit; details are bounded by the CHECK at 2,000,000 bytes.
const noCap=copyOf(full);
exec(noCap,"INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details,child_count) VALUES (7000,'cap','watchlist','archive',0,'2025-03-01T10:00:00.000Z','2025-03-01T10:00:00.000Z','"+String(9999999999999-Date.parse('2025-03-01T10:00:00.000Z')).padStart(13,'0')+"1cap','"+'d'.repeat(64)+"',0,'"+'d'.repeat(64)+"','{}',2)");
exec(noCap,"INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,title) VALUES ('cap','"+'d'.repeat(64)+"','added',0,'letterboxd','"+'i'.repeat(5000)+"','"+'Ж'.repeat(5000)+"')");
assert.throws(()=>exec(noCap,"INSERT INTO event_ref (event_id,gen,role,ord,source_kind,source_ref,title) VALUES ('cap','"+'d'.repeat(64)+"','added',1,'letterboxd','x','"+'я'.repeat(40001)+"')"),/CHECK constraint failed/,'only the 80,000-byte transport bound of one text value');
const biggest=sql(full,"SELECT max(length(CAST(title AS BLOB))+length(CAST(source_ref AS BLOB))+length(CAST(ratingObservedAt AS BLOB))) AS n FROM (SELECT title,source_ref,rating_observed_at AS ratingObservedAt FROM event_ref)")[0].n;
assert.ok(Number(biggest)<2000);
assert.throws(()=>exec(full,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details) VALUES (999,'big','t','archive',0,'2026-12-05T00:00:00.000Z','2026-12-05T00:00:00.000Z','x','${'a'.repeat(64)}',0,'${'a'.repeat(64)}','not json')`),/CHECK constraint failed/);

// ---- Schema facts: STRICT, no default product cap, constraints -----------------------------------------------------------
for(const table of ['event_record','event_ref','event_source','event_legacy_key','event_assert'])assert.match(sql(full,`SELECT sql FROM sqlite_master WHERE name='${table}'`)[0].sql,/\) STRICT/);
assert.throws(()=>exec(full,"INSERT INTO event_record (id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details) VALUES ('x'||'y','epg','live',1,'2026-12-05T00:00:00.000Z','2026-12-05T00:00:00.000Z','k','"+'b'.repeat(64)+"',0,'"+'b'.repeat(64)+"','{}')"),/event_record_seq|CHECK constraint failed/,'a live row without a seq or a computed key is refused');
assert.throws(()=>exec(full,"INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details) VALUES (5000,'"+'i'.repeat(121)+"','epg','live',1,'2026-12-05T00:00:00.000Z','2026-12-05T00:00:00.000Z','k','"+'b'.repeat(64)+"',0,'"+'b'.repeat(64)+"','{}')"),/CHECK constraint failed/,'a live id is at most 120 characters');
// An archive id may be up to 160 characters (the legacy reference grammar): the sort_key tie is that id.
const longId='L'.repeat(160),at='2025-03-01T10:00:00.000Z';
exec(full,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details) VALUES (6000,'${longId}','watchlist','archive',0,'${at}','${at}','${String(9999999999999-Date.parse(at)).padStart(13,'0')}1${longId}','${'c'.repeat(64)}',0,'${'c'.repeat(64)}','{}')`);
assert.throws(()=>exec(full,`INSERT INTO event_record (seq,id,type,origin,origin_rank,occurred_at,published_at,sort_key,gen,rev,rev_digest,details) VALUES (6001,'${'M'.repeat(161)}','watchlist','archive',0,'${at}','${at}','x','${'c'.repeat(64)}',0,'${'c'.repeat(64)}','{}')`),/CHECK constraint failed/);
console.log('migration 0059 event record ok');
