# AIR-774: Events D1-native design probes (offline)

**Date:** 5 December 2026 (UTC). **Baseline:** `main` `5016fb9`. **Scope:** offline code reading, two scratch SQLite probes (`node:sqlite`, Node 22) and the Cloudflare D1 documentation. No production read, no D1 or R2 access, no census. **Status of the evidence:** it distinguishes design alternatives; it is **not** a D1 proof and **not** a production size distribution. It supports [ADR 0240](../../adr/0240-events-are-d1-owned-relational-facts.md) (Proposed).

## What each probe shows

| Question | Result | Limit of the result |
| --- | --- | --- |
| Does an idempotent insert burn `seq`? | `INSERT … ON CONFLICT(id) DO NOTHING` on an `AUTOINCREMENT` table **consumes** a sequence value per ignored replay (two replays, then a new row received `seq` 4 instead of 2). A `BEFORE INSERT … RAISE(IGNORE)` trigger (the [0057](../../../migrations/0057_event_publication.sql) mechanism) and `INSERT … SELECT … WHERE NOT EXISTS` do not (new row `seq` 2). | SQLite semantics; D1 is SQLite but the probe did not run on D1 |
| Is parent plus child insert atomic? | In one transaction, a failure on the third child row left no parent and no children. The repository already relies on the D1 batch being one transaction ([`closeSlot`](https://github.com/vladimino/iptv-watchlist/blob/5016fb9/src/letterboxd-sync.js#L241)). | SQLite transaction semantics, not a D1 fault test |
| Exact replay versus conflict | Comparing a stored content digest on the existing `id` classifies exact replay (same digest, same `seq`) and conflict (different digest) | Classification logic only |
| Query plans (scratch schema, not the real migrations) | newest-first by `seq`: `SEARCH event USING INTEGER PRIMARY KEY (rowid<?)`; by type: `event_by_type (type=? AND seq<?)`; children of one event: primary key `(event_id, role, ord)`; Events of one film: a child row that carries `event_seq` with index `(film_id, event_seq DESC)` is a `COVERING INDEX` with no temp B-tree, while a join through `event.id` needs `USE TEMP B-TREE FOR ORDER BY` | A plan on an empty scratch table distinguishes access paths, not cost at production size |
| Worst-case size of one watchlist film under the `eventFilmOf` caps (id 80, title 200 characters in Cyrillic, tmdb 20, rating, `ratingObservedAt` 40, `explainedBy`) | 651 bytes of JSON; a typical film about 96 bytes. One 2,000,000-byte value would hold at least 3,072 worst-case or 20,833 typical films. As child rows at 7 columns and 100 bound parameters: 14 rows per statement, 72 statements per 1,000 films, 358 per 5,000. | Caps come from the writer code; the real diff size in production is **unknown** |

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

## Unknowns this evidence does not settle

The number, size and type mix of objects under `events/items/`; the real size of a watchlist or Discovery event; D1 duration and memory behaviour of a large import; total D1 capacity consumed by imported history; behaviour of existing browser sessions during an import (a client fixture proof belongs to the implementation). Each is a named gate in ADR 0240, not an assumption.
