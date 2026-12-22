# AIR-982 S3: Person search index reconciler / backfill planner (22 Dec 2026)

**Scope.** [ADR 0270](../../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 3, slice S3, mirroring the Film index reconciliation of ADR 0243. Offline only: the real numbered chain, real Person writers to build a legacy world (staged tables absent, so no unit), then `migrations/staged/person-search-index.sql` applied to the scratch sqlite3 file (D1 stand-in of `tests/d1-standin.mjs`). No production read or write, no schema apply, no marker change, no operator entry point exists. Execution is a separate operation-specific owner GO; the exact steps are in the [runbook](../../runbooks/person-search-index-backfill.md).

**Delivered.** `src/person-search-index-reconciler.js` (read only, imported by nothing in the Worker) and `tests/person-search-index-reconciler.mjs`. It plans, per Person, `build` (missing unit), `repair` (stale unit) and `delete` (rows on a Person without members), compares against the stored unit as a whole, reports a stray dimension (index rows without a Person row), packs actions into batches, and judges a whole pass with an activation gate. The planned statements are the S2 unit statements with the S2 input fence, so a plan made from a stale read rolls its batch back.

## Results (offline)

| Case | Result |
| --- | --- |
| Absent schema / partial schema | absent: nothing examined, never a zero claim, gate closed; partial: typed `person_search_index_schema_inconsistent` (page and stray walk) |
| Fresh backfill, 7 Persons in pages of 2 | every Person with a member `missing` (the unnamed Person included), merge sources and the member-less Person `retired`; applying the plan makes the parity oracle (`tests/support/person-search-parity.mjs`) report no wrong unit and no orphan |
| Resume after interruption | two pages applied, a new walk from the recorded cursor examines exactly the remaining Persons and converges |
| Idempotent re-run / determinism | a second full pass plans nothing; the same page planned twice is byte for byte equal |
| Drift repair | a missing and an extra term row and a changed name input (stale), a removed unit (missing), a unit on a retired merge source (extra) are each found and repaired; the oracle agrees; a plan whose fence no longer holds is refused whole and writes nothing |
| Strays | a Person row removed with foreign keys off: found by the stray walk, gate blocks |
| Marker | the planner and the clean gate never open `person_search_state`; every statement it issues is a SELECT; no planned statement names the marker; the module text contains no write |
| Gate | complete + exact + stable + canonical authority is the only `ok`; a skipped range, a pass not from the first key or short of the end, a missing stray walk, moved pins, and a non-canonical authority each block |
| Bounds | limit 1 to 50 (others refused); 12 queries per page whatever the size; batches at most 950 statements and 1 000 000 bytes; an over-reference unit stands alone and is flagged; a provider-limit refusal is typed `unavailable` |
| Over-reference unit | the maximum unit (64 names of one 120-character word) on a 116-character legacy id plans as one batch of 391 statements, 1 331 889 bytes, `overReference`, every provider limit holding (consistent with the S2 composed-batch table) |

## Mutation checks (once, by hand, final code)

Each mutant makes the new test fail and was reverted: a stale unit classified exact; rows on a member-less Person ignored; membership ignored (every Person treated as retired); page contiguity ignored in the aggregate; moved pins ignored by the gate. A mutant that ignores the resume cursor loops forever and was stopped by hand (the walk never reaches its end).

## Limits and uncertainties

SQLite 3.45.1 stands in for D1; query counts are the planner's own, rows read per page were not measured on D1 (a page of 50 Persons at the reachable maximum unit would read up to 50 x 7 681 term rows, ordinary Persons tens). The Person authority mode is reported in the pins and enforced by the gate, not by the page (the S2 writers do not consult it either). The 950-statement and 1 000 000-byte figures are repository references, not provider limits. No operator surface exists; running the planner in production needs a separate approved delivery (the Film precedent, AIR-971). The ADR register is unchanged: this slice is implementation of Accepted decisions, none was amended. [ADR 0270](../../adr/0270-canonical-person-search-detail-and-owner-editor-in-admin.md) says the reconciler sets the readiness marker to open; that is read as the S3 reconciler's separately authorised execution step, the explicit marker operation of the S3 runbook. The planner itself stays read-only and never writes the marker.
