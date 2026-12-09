# AIR-916: Catalog Enrichment D1 round trips, first slice (9 Dec 2026)

**Status:** offline implementation evidence (L0). No production read or write, no flag, Task, migration or manual tick. These are FIXTURE measurements (`scripts/catalog-enrichment-harness.mjs`, real drainer on the real migrated schema, sqlite3 stand-in): they count statements, not production latency, billed rows or provider time, and they are not a production benchmark.

## Change (slice 1)

Two **monotonic, positive** schema facts are now served from the existing AIR-688 operation scope (`env.gateReuse`, `reuseSchemaFact` family; no second cache) instead of being re-read at every unit's routing read:

1. `readAuthority` (`src/film-person-authority.js`): the four-table inventory and the `schema_contract` version. Kept only when all four tables exist and the version is at or above `FILM_PERSON_MIN_VERSION`; a missing, partial, unknown, failing or low-version answer keeps nothing and keeps its previous behaviour (including the stand-in `legacy` path). Only the `servedOnly` read (`readAuthority`) uses the scope; `readMarker`/transition reads stay fully fresh.
2. `readPersonSchema` (`src/canonical-person-key.js`): the 15-object `sqlite_master` inventory, kept only when COMPLETE.

**Not reused, still read fresh at every routing boundary and writer:** marker mode/cutover/generation, fence, baseline state, the Person authority row/version/fence, unit generation, receipts, provenance control. Every canonical batch still asserts the marker generation inside its own transaction. `dropGateReuse` clears the facts together with the gate. No schema, flag, budget, concurrency, fairness or retry change.

## Before / after (same fixtures, same commit base `b850dfe`)

| Fixture | Statements before | after | Δ | Units | Upstream requests |
| --- | --- | --- | --- | --- | --- |
| `base 20 12` (statements/Film) | 748.4 | 697.8 | −6.8% | 320 → 320 | 40 → 40 |
| `base 60 40` large cast (statements/Film) | 1877.7 | 1746.1 | −7.0% | 2640 → 2640 | 173 → 169 |
| `mixed 24 24` (total statements) | 36250 | 34081 | −6.0% | 768 → 768 | 113 → 113 |

Attribution of the saving: routing read −2 statements per unit (inventory + version), Person capability probe −1 per credits unit. The Worker-side effect is the same number of statements fewer, not a latency claim.

## Not done in this slice (remaining candidates, not promised)

The profile still shows, per unit, three receipt SELECTs and two `canonical_revision` SELECTs, and a second Film snapshot read around the receipt reservation. These cross receipt reconciliation and lost-response guards; removing any of them needs a per-path proof of fresh reconciliation and is left for a following slice or a narrow concept brief. The −20–30% hypothesis is not reached by this slice alone and is not claimed.

## Proof

`tests/film-person-gate-reuse.mjs` sections 11–13 (routing read costs one statement after a positive answer; a marker moved to `held` is seen at the very next routing read; no scope reuses nothing; a low version is not kept; an incomplete Person inventory is not kept). Production comparison on natural slices after deploy is a separate, post-merge step and is **not** part of this document.
