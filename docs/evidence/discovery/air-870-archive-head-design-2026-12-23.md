# AIR-870: Discovery archive head, design and offline proof (2026-12-23 UTC)

Card [AIR-870](https://trello.com/c/M6cShAeU). Code traced on main `280fb224`. Offline only: local stand-ins and SQLite; no production read or write, no migration file, no runtime change. Contract: [Discovery archive head](../../reference/data/discovery-archive-head.md).

## What was run

`node tests/discovery-archive-head-contract.mjs` passed (Node 22.24.0, sqlite3 3.45.1):

- six bounded commits of the real writer build the archive and a manifest chain;
- the proposed columns are added to a populated copy of migrations 0001 to 0012; the marker row is unchanged;
- the baseline refuses a missing manifest, a missing segment, a corrupt segment and a pointer without `manifestId`;
- cutover is stepped with an R2 writer racing the held window; the D1 head then yields the same records as the R2 pointer, and no archive object is added or removed by the cutover;
- the CAS refuses a stale revision, another or expired lease, a changed published generation and a held marker; a lost response is unknown when nothing applied and recovered when it did; replay does not advance twice;
- the current code against the retired pointer fails with `Discovery archive manifest missing` with no archive write and no publication, scan and reconcile answer `409`, and an in-flight writer loses its compare-and-swap.

## Finding in current behaviour (not changed here)

One-off local run of the current writer: after five bounded commits, the segment object that the next commit rewrites was removed from the bucket before that commit. The commit succeeded, and the new manifest entry for that segment held **1** item where the undamaged twin held **2**. `readLedgerSegment` treats a missing object as an empty segment. Digests recorded in the manifest are not checked on read. Production was not inspected; this says nothing about whether any segment is missing there.

## Limits

The reference model is not the runtime implementation. D1 and R2 latency, R2 `sha256` put verification and the CPU cost of read-side digests were not measured.
