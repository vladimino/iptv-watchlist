# AIR-774: Events D1-native design probes (offline)

**Date:** 5 December 2026 (UTC); revised the same day after the independent design review. **Baseline:** `main` `5016fb9`. **Scope:** offline code reading, scratch SQLite probes (`node:sqlite`, Node 22) and the Cloudflare D1 documentation. No production read, no D1 or R2 access, no census. **Status of the evidence:** it distinguishes design alternatives; it is **not** a D1 proof and **not** a production size distribution. It supports [ADR 0240](../../adr/0240-events-are-d1-owned-relational-facts.md) (Proposed).

## What each probe shows

| Question | Result | Limit of the result |
| --- | --- | --- |
| Does an idempotent insert burn `seq`? | `INSERT … ON CONFLICT(id) DO NOTHING` on an `AUTOINCREMENT` table **consumes** a sequence value per ignored replay (two replays, then a new row received `seq` 4 instead of 2). A `BEFORE INSERT … RAISE(IGNORE)` trigger (the [0057](../../../migrations/0057_event_publication.sql) mechanism) and `INSERT … SELECT … WHERE NOT EXISTS` do not (new row `seq` 2). | SQLite semantics; D1 is SQLite but the probe did not run on D1 |
| Is parent plus child insert atomic? | In one transaction, a failure on the third child row left no parent and no children. The repository already relies on the D1 batch being one transaction ([`closeSlot`](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/letterboxd-sync.js#L241)). | SQLite transaction semantics, not a D1 fault test |
| Exact replay versus conflict | Comparing a stored content digest on the existing `id` classifies exact replay (same digest, same `seq`) and conflict (different digest) | Classification logic only |
| Query plans (scratch schema, not the real migrations) | newest-first by `seq`: `SEARCH event USING INTEGER PRIMARY KEY (rowid<?)`; by type: `event_by_type (type=? AND seq<?)`; children of one event: primary key `(event_id, role, ord)`; Events of one film: a child row that carries `event_seq` with index `(film_id, event_seq DESC)` is a `COVERING INDEX` with no temp B-tree, while a join through `event.id` needs `USE TEMP B-TREE FOR ORDER BY` | A plan on an empty scratch table distinguishes access paths, not cost at production size |
| True size upper bound of one film under the `eventFilmOf` caps (id 80, title 200, tmdb 20, `ratingObservedAt` 40) | JSON bytes: 725 Cyrillic, 1,365 four-byte characters, **2,005 control characters** (six bytes each when escaped); column bytes at most 1,280 for the longest text. At least 997 worst-case films fit in one 2,000,000-byte value; a statement of 7 parameters inserts 14 child rows. (The earlier 651-byte figure was a sample, not a bound.) | Caps come from the writer code; the production diff size is **unknown** |
| Target order `(published_at DESC, origin_rank DESC, seq DESC)` | Feed page: `SEARCH event USING INDEX event_feed`; type page: `event_type_feed`; live head: `COVERING INDEX event_live_seq` (partial, `origin_rank=1`); live `after`: `event_live_seq (seq>?)`; Film page with `SELECT DISTINCT event_seq`: `COVERING INDEX event_film_by_film`; children of a parent: primary key `(event_seq, role, ord)` with `ord` range; **no temp B-tree in any plan** | Empty-table plans distinguish access paths, not cost |
| Dedup and tie behaviour with data | The same film in two roles of one Event returns that Event once, in order; at an equal time a live row sorts before an archive row, including an archive row inserted later | Logic on a scratch schema |
| Staged large Event (5,000 children) | A wrong expected count leaves no parent and 5,000 invisible staged rows; the right count gives one parent, 5,000 children and an empty stage; a replay is a no-op and burns no `seq` | SQLite semantics, not a D1 batch-size or fault test |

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

## Unknowns this evidence does not settle

The number, size and type mix of objects under `events/items/`; the real size of a watchlist or Discovery event; D1 duration and memory behaviour of a large import; total D1 capacity consumed by imported history; the D1 batch size and inline bound of a large Event; behaviour of existing browser sessions during an import and the offline counterexamples of the import protocol (fixtures belong to the implementation). Each is a named gate in ADR 0240, not an assumption.
