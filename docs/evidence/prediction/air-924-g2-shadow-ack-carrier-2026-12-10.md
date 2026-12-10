# AIR-924: Predictions P8/G2, durable shadow acknowledgement carrier, offline preparation (10 Dec 2026)

Captured 10 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in over the real chain including migrations 0064, 0068 and the later numbered files present on `main` (533c1c9). No production read or write, no D1 or R2 mutation, no schema apply, no migration number taken, no journal ENABLE, no snapshot, no backfill, no model, TMDB, sync or discovery call, no Task, flag or Access change. The numbered delivery and the apply are separate, owner-gated steps and are **not** part of this evidence.

## What was delivered

- `migrations/staged/prediction-shadow-ack.sql`: unnumbered candidate. One STRICT `prediction_shadow_ack` row per activation (position, applied generation of each stream, single binding, typed baseline receipt, stamped coverage checkpoint) and four triggers (no delete, no replace, fixed identity, monotone). No second table, no change to the P18 control singleton, the markers, the journal, a writer or a flag.
- `src/prediction-shadow-backfill.js` (still dormant): the acknowledgement carries the applied vector; the compare-and-swap compares it as part of the full previous state; resume reads it from the row (`applied_vector_invalid` when missing or below the baselines). The journal-derived aggregate remains only as the read-only `appliedVectorAudit`.

## Measurement: `appliedVectorOf` over a growing journal (`tests/prediction-shadow-backfill.mjs`, 6c)

Real 0068 schema, three streams, one event and one commit marker per commit, acknowledged to the high-water; SQLite VM steps of the single statement.

| Acknowledged commits | Derived aggregate (previous design) | One keyed read of the acknowledgement row |
| --- | --- | --- |
| 300 | 10,470 | 15 |
| 1,200 | 41,071 | 15 |
| 4,800 | 167,071 | 15 |

Query plan of the derivation: `SEARCH prediction_change_journal USING INTEGER PRIMARY KEY (rowid<?)` plus a temp B-tree for the group, i.e. every journal row at or below the acknowledged sequence is read on every resume (linear, ~35 steps per commit here; real events add rows). Options compared: aggregate (linear), keyed per-stream lookup through `UNIQUE(stream, generation)` (cost depends on the unacknowledged window, needs a journal join per candidate), three counters in the same row (constant; chosen). The persisted vector equals the audit's answer at the acknowledged sequence after every interrupted pass. This is a measurement, not a threshold; no ceiling was introduced.

## What was shown

| Obligation | Result |
| --- | --- |
| Carrier on a populated predecessor (6a) | Exactly one table, its autoindex and four triggers are added; every existing object definition and every existing row is byte-identical; no row inserted; `schema_contract` unchanged; integrity and foreign key checks clean; an instrumented commit and the dormant consumer still run |
| Bypass resistance (6b) | Delete, replace, identity change, lowering the position or any counter, a forward move without a commit id, a stamp without coverage, invalid coverage JSON and a mistyped counter are all refused by the table |
| Resume across three streams (6d) | Ten interleaved commits resumed under a tiny page budget: after every pass the persisted vector equals the journal-derived vector at the acknowledged sequence, counters are monotone, every group is applied exactly once, the final vector equals the stream counters, a further pass performs no applied-vector read |
| Full-state compare-and-swap with the vector (6e) | A stale previous vector is refused; incomplete previous or next vectors raise; a lower counter is refused by the carrier; a stored vector below the baselines or missing is refused on resume; a batch whose receipt was lost is recognized from the full persisted state including the vector |
| Statement budget | `ACK_BATCH_STATEMENTS` stays 3 (guard, compare-and-swap, write) for the initial and the update batch; the existing 1 and 2 rejected, 3 valid fixtures pass unchanged |
| Dormant | Still imported by nothing but its test |

## Not shown, and not claimed

No numbered file, no number, no apply, no readback; the live predecessor chain and the other pending apply cards were **not** verified (no production access in this scope; the 0073 applied state in the registry is a documented history, not a live read). No P8 acceptance, no G1 or G3 progress, no backfill.
