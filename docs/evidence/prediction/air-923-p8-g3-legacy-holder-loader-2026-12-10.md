# AIR-923: D1-native Predictions P8, bounded legacy-holder inventory loader (gap G3), offline (10 Dec 2026)

Captured 10 Dec 2026 (UTC). Level L0: local files, a migrated sqlite D1 stand-in over the real legacy schema (migration 0007 tables, 0024 recovery, the full chain for the other fixtures) and an in-memory object map. **No production read or write**, no D1 or R2 access, no corpus read, no schema number or apply, no journal ENABLE, no snapshot, no backfill, no model, TMDB, sync or discovery call, no flag, Task, Access change, retry or lease reset. The loader is dormant: nothing in the Worker, runner, route, script or tool imports it. This is offline evidence of the loader contract, **not** a real-corpus result and not acceptance of P8 (P8 completes only with [AIR-926](https://trello.com/c/5osYjpA7)).

Module: [`src/prediction-legacy-holder-loader.js`](../../../src/prediction-legacy-holder-loader.js). Test: `tests/prediction-legacy-holder-loader.mjs`. Contract: [prediction-shadow-backfill reference, G3 section](../../reference/data/prediction-shadow-backfill.md#the-legacy-holder-loader-g3-air-923). Downstream: [AIR-925](https://trello.com/c/M5K93AaX) integration, [AIR-926](https://trello.com/c/5osYjpA7) production operation.

## What was shown

| Obligation | Result |
| --- | --- |
| Real stored shapes into the real P4 | Legacy-writer-shaped objects (content-addressed fingerprint body with inline evidence, prediction body keyed by its canonical digest, retained generation record) are loaded into P4 items. `reconcileHolders` chooses the current pointer of the two-spelling Film with the real assessor; the retained older occurrence is lineage evidence with the **stored** generation timestamp, basis `unknown_legacy`. |
| Attribution | One item per Film carries every spelling that has rows; a spelling that resolves elsewhere is not its holder; unproven and conflicting keys are fenced items with unverified declared digests and no body read; a throwing resolver fences instead of guessing. |
| Integrity | A missing, mismatching, unparseable or oversized body and a disagreeing row become typed stubs; the Film is `unavailable`, nothing is chosen, `unaccounted` stays 0. An overwritten generation that nothing retains leaves `boundGeneration` null (no inferred occurrence); a verified journal-evidence hook is the only way to bind it. An absent or throwing compatibility rule is an absent fact. |
| Balanced accounting | Rows handed over equal rows read and, for an unmoved authority, the pinned counts; P4 `inventoried` equals rows handed minus repeated references plus derived occurrences; `baselineCountsOf` yields counts accepted by `countsProblem`. Movement of the authority is reported and the balance is then not asserted. |
| Bounds | Keyset statements carry `LIMIT` and `ORDER BY`; three bounded row statements per page; every statement is a SELECT; a row budget that does not fit is a typed stop at the same cursor with nothing handed over; read failure ends typed with the cursor on the last page handed over. |
| Restart and exhaustion | A pass stopped at `maxPages` and resumed from `cursor` with `seedDigest` yields exactly the items and the digest of an unbroken pass. |
| Control state | One queue decode (plain and `dict1`), `retry_or_hold` identity with `held` from `attempts >= 10`, recovery revision and intents by keyset, all mapped by P4 `mapControlRecords` (equal collapse, ambiguous kept with every source, fenced mapped to nothing); absent recovery tables are `recovery_not_installed`; budgets typed. |
| Source pin | `sourcePinOf(identity)` gives the `{loaderVersion, inventoryDigest}` the P8 snapshot token requires; another inventory is another pin. |
| Dormant | Import-closure scan and source scan: no Worker, runner, route, script or tool imports the module; no write statement, clock, randomness or network call in its source. |

## Finding and the one change to delivered code

The legacy writer hashes the fingerprint body **with** its inline `evidence` map; the P4 integrity check recomputed the features-only identity, so a real legacy body with evidence would have been `fingerprint_mismatch`. `fingerprintBodyIdentityOk` now accepts either identity (both recompute a digest of the stored bytes; a mutated body satisfies neither, asserted). `src/prediction-d1.js` gains two exports (`decodeQueueDocument`, `QUEUE_PREFIX`) so the loader reuses the production queue decoder; no behaviour change.

## Limits of this evidence

- No real corpus was read: real body sizes, key cardinalities, spelling counts and the share of unretained older generations are unknown until AIR-926.
- Provisional default limits only; no wall-clock or ceiling is claimed.
- The compatibility rule, the identity resolver and `spellingsOf` are injected; their real compositions are part of AIR-925.
- Auxiliary-stage holds are not inventoried (named `notInventoried`).
