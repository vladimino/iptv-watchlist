# AIR-774: Events D1-native design probes (offline)

**Date:** 5 December 2026 (UTC); revised the same day after the independent design review. **Baseline:** `main` `5016fb9`. **Scope:** offline code reading, scratch SQLite probes (`node:sqlite`, Node 22) and the Cloudflare D1 documentation. No production read, no D1 or R2 access, no census. **Status of the evidence:** it distinguishes design alternatives; it is **not** a D1 proof and **not** a production size distribution. It supports [ADR 0240](../../adr/0240-events-are-d1-owned-relational-facts.md) (Accepted).

## What each probe shows

| Question | Result | Limit of the result |
| --- | --- | --- |
| Does an idempotent insert burn `seq`? | `INSERT … ON CONFLICT(id) DO NOTHING` on an `AUTOINCREMENT` table **consumes** a sequence value per ignored replay (two replays, then a new row received `seq` 4 instead of 2). A `BEFORE INSERT … RAISE(IGNORE)` trigger (the [0057](../../../migrations/0057_event_publication.sql) mechanism) and `INSERT … SELECT … WHERE NOT EXISTS` do not (new row `seq` 2). | SQLite semantics; D1 is SQLite but the probe did not run on D1 |
| Is parent plus child insert atomic? | In one transaction, a failure on the third child row left no parent and no children (**reproduced by the first probe only** (`probe.mjs`, not reproduced in the scripts below); the third script below shows the equivalent rollback of a chunk). The repository already relies on the D1 batch being one transaction ([`closeSlot`](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/letterboxd-sync.js#L241)). | SQLite transaction semantics, not a D1 fault test |
| Exact replay versus conflict | Comparing a stored content digest on the existing `id` classifies exact replay (same digest, same `seq`) and conflict (different digest) | Classification logic only |
| **Historical** (first design, superseded by the `sort_key` rows below): query plans (scratch schema, not the real migrations) | newest-first by `seq`: `SEARCH event USING INTEGER PRIMARY KEY (rowid<?)`; by type: `event_by_type (type=? AND seq<?)`; children of one event: primary key `(event_id, role, ord)`; Events of one film: a child row that carries `event_seq` with index `(film_id, event_seq DESC)` is a `COVERING INDEX` with no temp B-tree, while a join through `event.id` needs `USE TEMP B-TREE FOR ORDER BY` | A plan on an empty scratch table distinguishes access paths, not cost at production size |
| True size upper bound of one film under the `eventFilmOf` caps (id 80, title 200, tmdb 20, `ratingObservedAt` 40) | JSON bytes: 725 Cyrillic, 1,365 four-byte characters, **2,005 control characters** (six bytes each when escaped); column bytes at most 1,280 for the longest text. At least 997 worst-case films fit in one 2,000,000-byte value; a statement of 7 parameters inserts 14 child rows. (The earlier 651-byte figure was a sample, not a bound.) | Caps come from the writer code; the production diff size is **unknown** |
| **Superseded design** (the order key was replaced by the immutable `sort_key`; the plans of the third probe below are the current ones): order `(published_at DESC, origin_rank DESC, seq DESC)` | Feed page: `SEARCH event USING INDEX event_feed`; type page: `event_type_feed`; live head: `COVERING INDEX event_live_seq` (partial, `origin_rank=1`); live `after`: `event_live_seq (seq>?)`; Film page with `SELECT DISTINCT event_seq`: `COVERING INDEX event_film_by_film`; children of a parent: primary key `(event_seq, role, ord)` with `ord` range; **no temp B-tree in any plan** | Empty-table plans distinguish access paths, not cost |
| Dedup and tie behaviour with data | The same film in two roles of one Event returns that Event once, in order; at an equal time a live row sorts before an archive row, including an archive row inserted later | Logic on a scratch schema |
| **Superseded design** (count-only staging; refuted, see below): staged large Event (5,000 children) | A wrong expected count leaves no parent and 5,000 invisible staged rows; the right count gives one parent, 5,000 children and an empty stage; a replay is a no-op and burns no `seq` | SQLite semantics, not a D1 batch-size or fault test |

## Cloudflare D1 documentation read on 5 December 2026 (Workers Paid)

Maximum string, BLOB or row size 2,000,000 bytes; SQL statement 100,000 bytes; bound parameters per query 100; queries per Worker invocation 1,000, and a `db.batch()` counts as one query; no separate documented cap on statements per batch; database size 10 GB; `LIKE`/`GLOB` pattern 50 bytes; a 30-second maximum query duration and 50 MB maximum result size (the page marks the latter as effective 2026-11-04). [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/): restore to any minute within 30 days on Workers Paid (7 on Free), always on, a restore overwrites the whole database in place, cancels in-flight queries, and returns a bookmark that undoes it; it cannot clone or fork. Provider limits change: re-verify at implementation.

## Reproduction

```js
// probe-seq.mjs: does an idempotent insert consume a sequence value?
import {DatabaseSync} from 'node:sqlite';
const mk = () => { const d = new DatabaseSync(':memory:'); d.exec("CREATE TABLE event(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL) STRICT;"); return d; };
const run = (d, sql, ids) => { for (const id of ids) d.prepare(sql).run(id); return d.prepare('SELECT max(seq) m FROM event').get().m; };
let d = mk(); console.log('ON CONFLICT DO NOTHING', run(d, "INSERT INTO event(id,type) VALUES(?,'t') ON CONFLICT(id) DO NOTHING", ['a','a','a','b']));      // 4
d = mk(); d.exec("CREATE TRIGGER ig BEFORE INSERT ON event BEGIN SELECT RAISE(IGNORE) WHERE EXISTS(SELECT 1 FROM event WHERE id=NEW.id); END;");
console.log('trigger RAISE(IGNORE)', run(d, "INSERT INTO event(id,type) VALUES(?,'t')", ['a','a','a','b']));                                          // 2
d = mk(); console.log('WHERE NOT EXISTS', run(d, "INSERT INTO event(id,type) SELECT ?,'t' WHERE NOT EXISTS(SELECT 1 FROM event WHERE id=?1)", ['a','a','a','b'])); // 2
```

Run with `node --no-warnings probe-seq.mjs`. Expected output: `4`, `2`, `2`.

The second probe is the full scratch script that produced the plan, ordering, dedup, staging and size rows above (`node --no-warnings probe-plans.mjs`, Node 22; expected output: the seven plans, `3,1` then `2` for the repeat-role Film page, `e2 > e1 > late-archive > e0`, wrong count `0` parents and `5000` staged, right count `1` parent, `5000` children and `0` staged, replay `1` parent with max `seq` 5, and the byte figures `725`, `1365`, `2005`, `1280`, `997`, `1465`):

```js
// AIR-774 scratch probe 2: target-order plans, live-only head/after, Film page with dedup, bounded details, staged large event, UTF-8 bounds.
import {DatabaseSync} from 'node:sqlite';
const db = new DatabaseSync(':memory:');
db.exec(`
CREATE TABLE event(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
  occurred_at TEXT NOT NULL, published_at TEXT NOT NULL, origin_rank INTEGER NOT NULL CHECK(origin_rank IN (0,1)), -- 1 live, 0 archive
  legacy_key TEXT UNIQUE, content_digest TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, child_count INTEGER NOT NULL DEFAULT 0, details TEXT) STRICT;
CREATE INDEX event_feed ON event(published_at DESC, origin_rank DESC, seq DESC);
CREATE INDEX event_type_feed ON event(type, published_at DESC, origin_rank DESC, seq DESC);
CREATE INDEX event_live_seq ON event(seq) WHERE origin_rank=1;
CREATE TABLE event_film(event_seq INTEGER NOT NULL, role TEXT NOT NULL, ord INTEGER NOT NULL, film_id TEXT, source_ref TEXT, title TEXT, year INTEGER, rating REAL,
  ev_published_at TEXT NOT NULL, ev_origin_rank INTEGER NOT NULL, PRIMARY KEY(event_seq, role, ord)) STRICT, WITHOUT ROWID;
CREATE INDEX event_film_by_film ON event_film(film_id, ev_published_at DESC, ev_origin_rank DESC, event_seq DESC) WHERE film_id IS NOT NULL;
CREATE TABLE event_stage(event_id TEXT NOT NULL, role TEXT NOT NULL, ord INTEGER NOT NULL, film_id TEXT, source_ref TEXT, title TEXT, year INTEGER, rating REAL, PRIMARY KEY(event_id, role, ord)) STRICT, WITHOUT ROWID;
`);
const plan = (label, q) => console.log(label.padEnd(34), '|', db.prepare('EXPLAIN QUERY PLAN ' + q).all().map(r => r.detail).join(' ; '));
plan('feed page (keyset)', "SELECT * FROM event WHERE (published_at,origin_rank,seq) < (?,?,?) ORDER BY published_at DESC, origin_rank DESC, seq DESC LIMIT 20");
plan('feed page by type', "SELECT * FROM event WHERE type=? AND (published_at,origin_rank,seq) < (?,?,?) ORDER BY published_at DESC, origin_rank DESC, seq DESC LIMIT 20");
plan('live head', "SELECT max(seq) FROM event WHERE origin_rank=1");
plan('live after watermark', "SELECT * FROM event WHERE origin_rank=1 AND seq>? ORDER BY seq LIMIT 100");
plan('film page, dedup before keyset', "SELECT DISTINCT event_seq, ev_published_at, ev_origin_rank FROM event_film WHERE film_id=? AND (ev_published_at,ev_origin_rank,event_seq)<(?,?,?) ORDER BY ev_published_at DESC, ev_origin_rank DESC, event_seq DESC LIMIT 20");
plan('children of 20 parents, bounded', "SELECT * FROM event_film WHERE event_seq IN (?,?,?) AND ord<? ORDER BY event_seq, role, ord");
plan('detail continuation', "SELECT * FROM event_film WHERE event_seq=? AND role=? AND ord>? ORDER BY ord LIMIT 100");
// repeat-role dedup behaviour with data: one event with the same film as added and in two ordinal positions
const pub = '2026-12-05T08:00:00.000Z';
db.exec(`INSERT INTO event(id,type,occurred_at,published_at,origin_rank,content_digest) VALUES('e1','watchlist','${pub}','${pub}',1,'d'),('e0','watchlist','${pub}','${pub}',0,'d'),('e2','watchlist','${pub}','${pub}',1,'d')`);
for (const [s, rows] of [[1,[['added',0],['removed',0],['added',1]]],[2,[['added',0]]],[3,[['added',0]]]]) for (const [role, ord] of rows) db.prepare('INSERT INTO event_film VALUES(?,?,?,?,NULL,NULL,NULL,NULL,?,?)').run(s, role, ord, 'f1', pub, s===2?0:1);
console.log('film page, repeat roles, limit 20:', JSON.stringify(db.prepare("SELECT DISTINCT event_seq FROM event_film WHERE film_id='f1' ORDER BY ev_published_at DESC, ev_origin_rank DESC, event_seq DESC LIMIT 20").all()), '(expect 3,1 live first at equal time, then archive 2)');
// Equal timestamps: a late archive row never sorts above an already-published live row at the same time.
db.exec(`INSERT INTO event(id,type,occurred_at,published_at,origin_rank,content_digest) VALUES('late-archive','watchlist','${pub}','${pub}',0,'d')`);
console.log('feed order at equal time:', db.prepare('SELECT id FROM event ORDER BY published_at DESC, origin_rank DESC, seq DESC').all().map(r => r.id).join(' > '), '(live before archive)');
// Staged large event: children inserted in chunked batches into event_stage (invisible), then ONE batch inserts the parent guarded by the child count and moves the children.
const N = 5000, eid = 'big-1';
for (let i = 0; i < N; i += 14) { db.exec('BEGIN'); for (let j = i; j < Math.min(N, i + 14); j++) db.prepare("INSERT OR IGNORE INTO event_stage(event_id,role,ord,film_id,title) VALUES(?,?,?,?,?)").run(eid, 'added', j, 'f' + j, 'Ф' + j); db.exec('COMMIT'); }
const finalize = (id, expected) => { db.exec('BEGIN'); db.prepare("INSERT INTO event(id,type,occurred_at,published_at,origin_rank,content_digest,child_count) SELECT ?, 'watchlist', ?, ?, 1, 'dig', ? WHERE (SELECT count(*) FROM event_stage WHERE event_id=?)=? AND NOT EXISTS(SELECT 1 FROM event WHERE id=?)").run(id, pub, pub, expected, id, expected, id);
  db.prepare("INSERT OR IGNORE INTO event_film SELECT e.seq, s.role, s.ord, s.film_id, s.source_ref, s.title, s.year, s.rating, e.published_at, e.origin_rank FROM event_stage s JOIN event e ON e.id=s.event_id WHERE s.event_id=? AND e.child_count=?").run(id, expected);
  db.prepare("DELETE FROM event_stage WHERE event_id=? AND EXISTS(SELECT 1 FROM event e WHERE e.id=? AND (SELECT count(*) FROM event_film c WHERE c.event_seq=e.seq)=e.child_count)").run(id, id); db.exec('COMMIT'); };
finalize(eid, N + 1); // wrong expected count: nothing becomes visible
console.log('wrong count  -> parent rows', db.prepare("SELECT count(*) n FROM event WHERE id=?").get(eid).n, 'staged', db.prepare('SELECT count(*) n FROM event_stage').get().n);
finalize(eid, N);
console.log('right count  -> parent rows', db.prepare("SELECT count(*) n FROM event WHERE id=?").get(eid).n, 'children', db.prepare('SELECT count(*) n FROM event_film WHERE event_seq=(SELECT seq FROM event WHERE id=?)').get(eid).n, 'staged left', db.prepare('SELECT count(*) n FROM event_stage').get().n);
finalize(eid, N); console.log('replay       -> parent rows', db.prepare("SELECT count(*) n FROM event WHERE id=?").get(eid).n, 'max seq', db.prepare('SELECT max(seq) m FROM event').get().m);
// UTF-8 worst case of one film under the eventFilmOf caps (id 80, title 200, tmdb 20, ratingObservedAt 40) as JSON text and as column bytes.
const mk = (c) => ({ id: c.repeat(80), title: c.repeat(200), tmdb: '9'.repeat(20), rating: 4.5, ratingObservedAt: c.repeat(40) });
const b = (o) => Buffer.byteLength(JSON.stringify(o));
console.log('film bytes: cyrillic', b(mk('я')), '| astral (4-byte)', b(mk('😀')), '| control char (JSON \\u00XX, 6 bytes)', b(mk('\u0001')), '| column bytes astral', Buffer.byteLength('😀'.repeat(320)));
for (const [n, v] of [['control', b(mk('\u0001'))], ['astral', b(mk('😀'))]]) console.log(n, 'films per 2,000,000-byte value', Math.floor(2e6 / v));
```

## Third probe: immutable order key and sealed generation-bound child sets (current design)

Two refutations found by the independent re-reviews and reproduced. (1) Count-only staging: `(e, 0, A0)` from attempt A and `(e, 0, B0), (e, 1, B1)` from attempt B with `INSERT OR IGNORE` satisfy a count of 2 for digest B while the committed children are `A0, B1`. (2) An unsealed generation: after finalizing `(e, g)` with children `0:A0, 1:A1`, a stale insert of ordinal 2 under the same `g` succeeded and became visible. The third script keys children by `(event_id, gen, role, ord)`, appends only to an **open** set, treats an identical row as a read-only replay (also after sealing), refuses a different or extra row, counts only real inserts, finalizes by a counter lookup that **seals the set in the same batch**, and reads the parent back (an absent parent is not a successful publication). A reaper **claims** an abandoned open set (a sealed set cannot be claimed), which refuses a late chunk and a late finalization, then deletes in bounded role-and-ordinal ranges.

Expected output (`node --no-warnings probe-sets.mjs`): feed order `L > A > B > C` (live first, then legacy id ascending, independent of import order); the feed and type keyset plans search `sort_key` with no temp B-tree; the Film page plan is a covering child index, a lookup of each parent by id and `USE TEMP B-TREE FOR ORDER BY` over that film's references (a measurement gate, not a fixed bound); `B finalizes first: ok` (visible `0:B0,1:B1`); `A finalizes after: event_identity_conflict`; `B replay: ok`, one parent, max `seq` 5; `child_conflict` for a conflicting child row; a chunk whose later row conflicts commits nothing (`staged 0`, `received 0`); a resumed chunk with a replayed row ends `received 3`; finalization plan `SEARCH event_set USING PRIMARY KEY`; sealed state `{"state":1,"received":2}`; **`post-seal NEW ordinal: set_not_open`** with the visible set unchanged; an exact replay after sealing `ok` with `received` still 2; the reaper claims an open set (`1`) and not a sealed one (`0`); after the claim a resumed chunk gives `set_not_open` and finalization `not_published` with no parent; after the bounded reap `0` children and `0` sets and a fresh attempt reopens (`ok`, `2`); the plan of the range delete is a primary-key search on `(event_id, gen, role, ord)`. In this script `film_id` plays the as-written reference; the separate resolved column of the ADR is not exercised. SQLite semantics only, not D1 and not a batch-size or fault test.

```js
// AIR-774 scratch probe 3: immutable legacy-equivalent order key, generation-bound child sets, conflicting same-count bodies, crash/replay, bounded finalization and cleanup.
import {DatabaseSync} from 'node:sqlite';
const db = new DatabaseSync(':memory:');
db.exec(`
CREATE TABLE event(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, origin_rank INTEGER NOT NULL,
  sort_key TEXT NOT NULL UNIQUE, gen TEXT NOT NULL, expected INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX event_type_feed ON event(type, sort_key);
CREATE INDEX event_live_seq ON event(seq) WHERE origin_rank=1;
CREATE TABLE event_set(event_id TEXT NOT NULL, gen TEXT NOT NULL, expected INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0, state INTEGER NOT NULL DEFAULT 0, -- 0 open, 1 sealed (visible), 2 claimed by the reaper
  created_at TEXT NOT NULL, PRIMARY KEY(event_id, gen)) STRICT, WITHOUT ROWID;
CREATE INDEX event_set_open ON event_set(created_at) WHERE state=0;
CREATE TABLE event_child(event_id TEXT NOT NULL, gen TEXT NOT NULL, role TEXT NOT NULL, ord INTEGER NOT NULL, film_id TEXT, title TEXT,
  PRIMARY KEY(event_id, gen, role, ord)) STRICT, WITHOUT ROWID;
CREATE INDEX event_child_by_film ON event_child(film_id, event_id, gen) WHERE film_id IS NOT NULL;
-- identical replay of a child row is ignored (and counts nothing); a different body under the same key aborts the whole statement/batch
-- a chunk may append only to an EXISTING OPEN set; an identical row is a read-only replay (also after sealing); anything else is refused
CREATE TRIGGER child_guard BEFORE INSERT ON event_child BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM event_child c WHERE c.event_id=NEW.event_id AND c.gen=NEW.gen AND c.role=NEW.role AND c.ord=NEW.ord AND c.film_id IS NEW.film_id AND c.title IS NEW.title) THEN RAISE(IGNORE)
              WHEN EXISTS(SELECT 1 FROM event_child c WHERE c.event_id=NEW.event_id AND c.gen=NEW.gen AND c.role=NEW.role AND c.ord=NEW.ord) THEN RAISE(ABORT,'child_conflict')
              WHEN NOT EXISTS(SELECT 1 FROM event_set t WHERE t.event_id=NEW.event_id AND t.gen=NEW.gen AND t.state=0) THEN RAISE(ABORT,'set_not_open') END; END;
CREATE TRIGGER child_count AFTER INSERT ON event_child BEGIN UPDATE event_set SET received=received+1 WHERE event_id=NEW.event_id AND gen=NEW.gen; END;
-- same id and same admission digest: no-op; same id and another digest: conflict, nothing else in the batch commits
CREATE TRIGGER event_guard BEFORE INSERT ON event BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM event e WHERE e.id=NEW.id AND e.gen=NEW.gen) THEN RAISE(IGNORE)
              WHEN EXISTS(SELECT 1 FROM event e WHERE e.id=NEW.id) THEN RAISE(ABORT,'event_identity_conflict') END; END;
`);
const rev = ms => String(9999999999999 - ms).padStart(13, '0');
const archiveKey = (ms, id) => rev(ms) + '1' + id;                                  // legacy key order: reverse time, then id ascending
const liveKey = (ms, seqHint) => rev(ms) + '0' + String(9999999999999999 - seqHint).padStart(16, '0'); // live first at an equal time, later seq first
const t = Date.parse('2025-03-01T10:00:00.000Z');
const ins = db.prepare('INSERT INTO event(id,type,origin_rank,sort_key,gen) VALUES(?,?,?,?,?)');
// 1. legacy order independent of ingestion order: A imported first, B discovered in a later pass, same `at`
ins.run('A', 'watchlist', 0, archiveKey(t, 'A'), 'g'); ins.run('C', 'watchlist', 0, archiveKey(t - 1000, 'C'), 'g'); ins.run('B', 'watchlist', 0, archiveKey(t, 'B'), 'g');
const live = db.prepare('SELECT 1'); db.exec(`INSERT INTO event(id,type,origin_rank,sort_key,gen) VALUES('L','watchlist',1,'${liveKey(t, 100)}','g')`);
console.log('feed order (time desc, live first, then legacy id asc):', db.prepare('SELECT id FROM event ORDER BY sort_key').all().map(r => r.id).join(' > '), '(expect L > A > B > C)');
const plan = (l, q) => console.log(l.padEnd(26), '|', db.prepare('EXPLAIN QUERY PLAN ' + q).all().map(r => r.detail).join(' ; '));
plan('feed keyset', 'SELECT * FROM event WHERE sort_key>? ORDER BY sort_key LIMIT 20');
plan('type keyset', 'SELECT * FROM event WHERE type=? AND sort_key>? ORDER BY sort_key LIMIT 20');
plan('film page (bounded sort)', 'SELECT e.id,e.sort_key FROM (SELECT DISTINCT event_id,gen FROM event_child WHERE film_id=?) r JOIN event e ON e.id=r.event_id AND e.gen=r.gen WHERE e.sort_key>? ORDER BY e.sort_key LIMIT 20');
// 2. generation-bound sets
const openSet = (id, gen, n) => db.prepare("INSERT OR IGNORE INTO event_set(event_id,gen,expected,created_at) VALUES(?,?,?,'2026-12-05T00:00:00Z')").run(id, gen, n);
const setState = (id, gen) => db.prepare('SELECT state,received FROM event_set WHERE event_id=? AND gen=?').get(id, gen);
const chunk = (id, gen, rows) => { db.exec('BEGIN'); try { for (const [ord, title] of rows) db.prepare('INSERT INTO event_child(event_id,gen,role,ord,film_id,title) VALUES(?,?,?,?,?,?)').run(id, gen, 'added', ord, 'f' + ord, title); db.exec('COMMIT'); return 'ok'; } catch (e) { db.exec('ROLLBACK'); return e.message; } };
const finalize = (id, gen, key) => { db.exec('BEGIN'); try {
  db.prepare("INSERT INTO event(id,type,origin_rank,sort_key,gen,expected) SELECT ?,'watchlist',1,?,?,expected FROM event_set WHERE event_id=? AND gen=? AND received=expected AND state=0").run(id, key, gen, id, gen);
  db.prepare('UPDATE event_set SET state=1 WHERE event_id=? AND gen=? AND state=0 AND EXISTS(SELECT 1 FROM event e WHERE e.id=? AND e.gen=?)').run(id, gen, id, gen); db.exec('COMMIT'); return db.prepare('SELECT 1 FROM event WHERE id=? AND gen=?').get(id, gen) ? 'ok' : 'not_published'; } catch (e) { db.exec('ROLLBACK'); return e.message; } }; // readback: an absent parent is NOT a successful publication
const visible = id => db.prepare('SELECT c.ord,c.title FROM event e JOIN event_child c ON c.event_id=e.id AND c.gen=e.gen WHERE e.id=? ORDER BY c.ord').all(id).map(r => r.ord + ':' + r.title).join(',') || '(not visible)';
// attempt A (digest dA): one child, then a conflicting same-count attempt B (digest dB): two children, same event id
openSet('e', 'dA', 1); chunk('e', 'dA', [[0, 'A0']]);
openSet('e', 'dB', 2); chunk('e', 'dB', [[0, 'B0'], [1, 'B1']]);
console.log('B finalizes first      :', finalize('e', 'dB', liveKey(t + 5000, 200)), '| visible:', visible('e'), '(expect only B0,B1)');
console.log('A finalizes after      :', finalize('e', 'dA', liveKey(t + 6000, 201)), '| visible:', visible('e'), '(expect event_identity_conflict, still only B0,B1)');
console.log('B replay               :', finalize('e', 'dB', liveKey(t + 7000, 202)), '| parent rows:', db.prepare("SELECT count(*) n FROM event WHERE id='e'").get().n, '| max seq:', db.prepare('SELECT max(seq) m FROM event').get().m);
console.log('conflicting child row  :', chunk('e', 'dB', [[1, 'X1']]), '| row unchanged:', visible('e'));
// 3. crash mid-chunk (a failure on the third child rolls the whole chunk back) and resume
openSet('big', 'dBig', 3);
console.log('chunk fails on 3rd row :', chunk('big', 'dBig', [[0, 'a'], [1, 'b'], [2, 'c'], [0, 'DIFFERENT']]), '| staged:', db.prepare("SELECT count(*) n FROM event_child WHERE event_id='big'").get().n, '| received:', db.prepare("SELECT received r FROM event_set WHERE event_id='big'").get().r, '(expect 0 and 0: nothing committed)');
console.log('resume (replay + rest) :', chunk('big', 'dBig', [[0, 'a'], [1, 'b']]), chunk('big', 'dBig', [[1, 'b'], [2, 'c']]), '| received:', db.prepare("SELECT received r FROM event_set WHERE event_id='big'").get().r, '(expect 3, replay counted nothing)');
console.log('finalize big           :', finalize('big', 'dBig', liveKey(t + 8000, 203)), '| children visible:', visible('big').split(',').length);
console.log('finalize plan          :', db.prepare("EXPLAIN QUERY PLAN INSERT INTO event(id,type,origin_rank,sort_key,gen,expected) SELECT ?,'w',1,?,?,expected FROM event_set WHERE event_id=? AND gen=? AND received=expected AND state=0").all().map(r => r.detail).join(' ; '));
// 4. sealed generation: a stale insert after sealing is refused and an exact replay is read-only
console.log('sealed set state       :', JSON.stringify(setState('e', 'dB')), '| visible', visible('e'));
console.log('post-seal NEW ordinal  :', chunk('e', 'dB', [[2, 'B2']]), '| visible:', visible('e'), '(expect set_not_open, still 0:B0,1:B1)');
console.log('post-seal exact replay :', chunk('e', 'dB', [[0, 'B0']]), '| received:', setState('e', 'dB').received, '(read-only: ok, still 2)');
// 5. reaper claim fenced against resumption and finalization; bounded ord-range deletes
openSet('gone', 'dG', 2); chunk('gone', 'dG', [[0, 'g0']]);
const claim = (id, gen) => db.prepare('UPDATE event_set SET state=2 WHERE event_id=? AND gen=? AND state=0').run(id, gen).changes;
console.log('reaper claims open set :', claim('gone', 'dG'), '| claim of a sealed set:', claim('e', 'dB'), '(expect 1 and 0)');
console.log('resume after claim     :', chunk('gone', 'dG', [[1, 'g1']]), '| finalize after claim:', finalize('gone', 'dG', liveKey(t + 9000, 300)), '| visible:', visible('gone'), '(expect set_not_open and not_published, no parent)');
for (const role of ['added', 'removed']) db.prepare('DELETE FROM event_child WHERE event_id=? AND gen=? AND role=? AND ord>=? AND ord<?').run('gone', 'dG', role, 0, 1000);
db.prepare('DELETE FROM event_set WHERE event_id=? AND gen=? AND state=2').run('gone', 'dG');
console.log('after bounded reap     :', db.prepare("SELECT count(*) n FROM event_child WHERE event_id='gone'").get().n, 'children,', db.prepare("SELECT count(*) n FROM event_set WHERE event_id='gone'").get().n, 'sets; fresh attempt reopens:', (openSet('gone', 'dG', 2), chunk('gone', 'dG', [[0, 'g0'], [1, 'g1']])), setState('gone', 'dG').received);
plan('open sets, oldest first', "SELECT event_id,gen FROM event_set WHERE state=0 ORDER BY created_at LIMIT 20");
plan('children by role+ord range', 'DELETE FROM event_child WHERE event_id=? AND gen=? AND role=? AND ord>=? AND ord<?');
```

## Unknowns this evidence does not settle

The number, size and type mix of objects under `events/items/`; the real size of a watchlist or Discovery event; D1 duration and memory behaviour of a large import; total D1 capacity consumed by imported history; the D1 batch size and inline bound of a large Event; behaviour of existing browser sessions during an import and the offline counterexamples of the import protocol (fixtures belong to the implementation). Each is a named gate in ADR 0240, not an assumption.
