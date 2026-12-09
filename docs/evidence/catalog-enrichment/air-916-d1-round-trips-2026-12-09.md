# AIR-916: Catalog Enrichment D1 round trips (9 Dec 2026)

**Status:** offline implementation evidence (L0). No production read or write, no flag, Task, migration or manual tick. These are FIXTURE measurements (`scripts/catalog-enrichment-harness.mjs`, real drainer on the real migrated schema, sqlite3 stand-in): they count statements, not production latency, billed rows or provider time, and they are not a production benchmark.

## Change

Two independent sources of saving, both without a new cache, state or contract:

1. **Monotonic positive schema facts reused inside the AIR-688 operation scope (`env.gateReuse`).** `readAuthority` (`src/film-person-authority.js`) keeps the four-table inventory and the `schema_contract` version once all four tables exist and the version is at or above `FILM_PERSON_MIN_VERSION`; `readPersonSchema` (`src/canonical-person-key.js`) keeps the 15-object inventory once COMPLETE. Absent, partial, unknown, failing or low-version answers keep nothing. Only the `servedOnly` read uses the scope; `readMarker`/transition reads stay fully fresh. **Not reused, read fresh at every routing boundary and writer:** marker mode/cutover/generation, fence, baseline, the Person authority row/version/fence, unit generation, receipts, provenance control. Every canonical batch still asserts the marker generation inside its own transaction; `dropGateReuse` clears the facts with the gate.
2. **One-statement Person plan (`planPersonMutation`, `src/canonical-person-mutation-producer.js`).** The person revision, the stored row and the role-collision probe were three sequential single SELECTs, run twice per Person unit (the pre-write plan and the deliberately fresh re-plan inside the write). They are now one SELECT with scalar subqueries: the same facts from one snapshot, still read fresh at both points, nothing kept between calls. Mutation anchors in `tests/canonical-person-mutation-producer-mutation.mjs` were moved to the new text (45 mutants killed).

No schema, flag, budget, concurrency, fairness, retry or unit-granularity change.

## Before / after (same fixtures, same base commit `b850dfe`)

| Fixture | Statements before | after | Δ | Units | Upstream requests |
| --- | --- | --- | --- | --- | --- |
| `base 20 12` | 14967 | 12975 | −13.3% | 320 → 320 | 40 → 40 |
| `base 60 40` large cast | 112663 | 95173 | −15.5% | 2640 → 2640 | 173 → 178 |
| `mixed 24 24` | 36250 | 31585 | −12.9% | 768 → 768 | 113 → 113 |

The handful of extra upstream requests and Films in the large fixture come from where the fixed per-run budget splits the runs, not from extra work per unit; compare totals per identical unit count. Attribution (`base 20 12`, units 320): routing schema facts −2 statements per unit and −1 per credits unit (≈ −1.0k together with the Person inventory); one-statement Person plan ≈ −1.0k (about −3 statements per Person plan, 2 plans per Person unit). Statements include the CAS assertions inside batches, so these are statement counts, not round trips; the saving is read round trips.

## Examined and deliberately left (no safe saving proven)

Three receipt SELECTs per unit remain, each guarding a different case: `readOperationHistory` (the keyed history fingerprint that the reservation asserts), `readReceipt` before the reservation, and the lost-response readback in `finishAttempt`. Dropping the pre-reservation read on the keyed path would change which error a lost reservation reports (`operation_key_moved` vs `operation_key_in_flight`, by which unique index the insert hits first); dropping the readback would trust a writer's own result in place of the committed receipt. Neither is changed. The remaining Film snapshot reread inside the writer is the TOCTOU re-plan that precedes the CAS-asserted batch and is kept too.

The −20–30% hypothesis is not reached and is not claimed; this evidence is offline FIXTURE data, not production latency.

## Proof

`tests/film-person-gate-reuse.mjs` sections 11–13 (routing read costs one statement after a positive answer; a marker moved to `held` is seen at the very next routing read; no scope reuses nothing; a low version is not kept; an incomplete Person inventory is not kept) and 14 (the Person plan is one read and keeps its absent / create / role-collision answers). Production comparison on natural slices after deploy is a separate, post-merge step and is **not** part of this document.
