# AIR-814: the Person key-claim DELETE scanned the whole claim table (13 Dec 2026)

**Status:** offline fix evidence plus three bounded read-only production observations. No production write, flag, Task, migration, lease or manual tick. The fixture numbers come from `scripts/catalog-enrichment-harness.mjs` (the real drainer on the real migrated schema, sqlite3 stand-in, injected upstreams); they count statements and measure a stand-in, they are not D1 rows read, billed rows, provider latency or CPU.

## Why this was looked at

The D6 catch-up drain repeatedly lost Workflow instances to `D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window` (Cloudflare Workflows `GET` of `iptv-catalog-enrichment`: 10 `errored` instances since 11 Dec 21:42Z, 8 of them with that message; the other 2 `film_person_unavailable`, a wrapper of a D1 write failure in `src/canonical-film-writers.js`). The owner asked to lower the cost of the useful work, not to slow the drain. The load source was not attributed by the RCA; this document is the first attribution step on the path the drain itself controls.

## Method

1. `scripts/catalog-enrichment-harness.mjs base 20 12 --plans`: the statement fingerprints of one drain ranked by call count, each with SQLite's `EXPLAIN QUERY PLAN` of one literal instance. A plan with an unindexed `SCAN` of a real table is a **hypothesis** of cost, not a measurement of provider load.
2. The same `EXPLAIN QUERY PLAN` run against production D1 (read-only, no row is read by the planner), to see whether the production planner chooses the same plan (there is no `sqlite_stat1` table in production, so the plan is chosen without statistics).
3. Table sizes by `SELECT MAX(rowid)` (an O(log n) read, an upper bound of the row count): `person_key_claim` about 104,600, `person` about 104,000, `catalog_enrichment_state` about 44,900, `film_person_credit` about 187,000.

## Finding

`claimsOfKeys` (`src/canonical-person-key.js`, ADR 0249 set-based claims) issued

```
DELETE FROM person_key_claim WHERE EXISTS (SELECT 1 FROM (<keys>) k WHERE k.scheme=person_key_claim.scheme AND k.value=person_key_claim.value) AND person_id IS NOT <holder>
```

Both in SQLite and in production D1 the plan is `SCAN person_key_claim`: every row of the table is visited and the key relation (a `json_each` list) is re-evaluated per row. The table holds about 10^5 rows in production, so the statement reads about 10^5 rows however few keys the unit touches. The harness shows it is issued about 27 times per Film that writes credits (540 calls for 20 Films), once per Person write batch.

Ranked by calls, the other fixtures' scan candidates are far smaller or already indexed:

| Rank | Statement | Calls (`base 20 12`) | Plan | Note |
| --- | --- | --- | --- | --- |
| 1 | Person key-claim DELETE | 540 | `SCAN person_key_claim` (~10^5 rows) | fixed here |
| 2 | `UPDATE catalog_enrichment_state SET retry_at=NULL ... WHERE rowid IN (SELECT rowid ... ORDER BY updated_at LIMIT ?)` (repair wake, `src/catalog-enrichment-producer.js`) | 80 (226 in `mixed 24 24`) | `SCAN catalog_enrichment_state` + temp B-tree (~4.5 x 10^4 rows) in production | not changed: conditional on a repairable deferred row, production frequency not measured |
| 3 | runnable-stream pick (`SELECT r.*, EXISTS ...`) | 168 | `SEARCH s USING INDEX catalog_enrichment_state_runnable`; the `SCAN r` is its own co-routine | indexed, not a table scan |

Everything else in the top of the profile is a single-row primary-key lookup or a `json_each`-driven insert.

## Fix

The DELETE now reads `WHERE (scheme,value) IN (SELECT k.scheme,k.value FROM (<keys>) k) AND person_id IS NOT <holder>`. Production plan of the new form: `SEARCH person_key_claim USING INDEX sqlite_autoindex_person_key_claim_1 (scheme=? AND value=?)`. The predicate is the same: `scheme` and `value` are `NOT NULL` on both sides (an invalid key is filtered out by `validKeySql`), so a key without a stored claim matches nothing in either form. No schema, flag, budget, concurrency, fence, receipt, provenance, lease or unit-granularity change; the statement count is unchanged.

## Before / after (fixture, same workload and seed)

`base 20 12` (20 Films, 13 cast members each, 320 units, 40 upstream requests), with `--claims=N` filler rows in `person_key_claim` (the filler belongs to no Person and the table's triggers are restored byte for byte):

| Filler claims | Before (wall) | After (wall) | Statements | Units | Requests | Semantic digest |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 4.0 s | not measured (the table is tiny) | 13,905 | 320 | 40 | n/a |
| 20,000 | 25.7 s | 3.7 s | before 13,920 / after 13,905 | 320 | 40 | identical (`--semantic`, all tables) |

The before run with 20,000 rows took 6.5 times the empty-table wall time for the identical work; after the fix it is back to the empty-table figure. The 15 extra statements of the "before" run are a run-boundary difference (the slow run hit the per-step wall budget one handover earlier), not different work: the end state digest is identical. A natural production comparison (films/hour, statements per unit, Workflow `errored` rate) is a separate step after the ordinary deploy.

## Proof

- `tests/person-key-claim-plan.mjs` (core suite): on a populated table the plan of every `claimsOfList` statement has no `SCAN person_key_claim` and the DELETE searches the primary key; the new predicate deletes exactly what the previous EXISTS form deleted on the same fixture (unchanged holder keeps its claim, a changed mapping and a holderless key lose it, a key outside the list is untouched). The test fails on the previous code.
- The existing suites that exercise the claim path pass unchanged: `canonical-person-writers-shadow`, `canonical-person-membership`, `canonical-person-v1-parity`, `canonical-person-reader`, `film-person-gate-reuse`, `catalog-enrichment-units`, `catalog-enrichment-drain`, `catalog-enrichment-credits-namespace`, `migration-0058-canonical-person`.

## Not proven / limits

- **Per-query provider attribution is not available.** D1 rows read/written per statement and the load of each 10 second window are not exposed by the telemetry reachable here, so it is **not proven** that this statement is the dominant cause of the overload, nor how much of it the fix removes. What is proven: it read about 10^5 rows per call where an indexed lookup suffices, in the plan SQLite and production D1 both choose.
- Other D1 consumers share the database (Producer, EPG, predictions, Monitor); their share is unknown.
- The resilience question (why a D1 error ends the Workflow instance and leaves its last tick `started`) is a separate reliability defect and is not addressed here.
- Fixture wall times measure a sqlite3 CLI process per statement; they are an indicator of the scanned volume, not production latency.

## 14 Dec 2026 — [AIR-946 O1](https://trello.com/c/HMHo39uc): remaining Person work

Baseline `3c7f37e5` already contains [#1499](https://github.com/vladimino/iptv-watchlist/pull/1499) ([deployment](https://github.com/vladimino/iptv-watchlist/actions/runs/49129969732)). The Controller's sampled Insights baseline for 9–14 Dec attributes 18.91B and 4.94B reads to the old correlated DELETEs (95,110 and 2,844 executions). Neither was in the top eight on 14 Dec through 14:07 UTC. That does **not** establish zero executions or a steady-state saving. Comparable natural windows around deployment, normalized by useful work, remain a Controller check. No live queries or forced runs for this comparison.

**Recurring paths.** Run `HARNESS_PROFILE_ALL=1 node scripts/catalog-enrichment-harness.mjs base 20 12 --claims=100000 --plans --semantic` on both trees. The Person writer already handles all native keys before evidence; evidence cannot change their holder. Keep that pass and derive only other assertions afterwards. Credit upserts and Film merges derive the union of native and evidenced keys once; removal alone still bumps revisions. The DELETE still seeks `(scheme,value)`. The statement-local `kf` CTE prevents SQLite pushing key validation into the evidence lookup (`SEARCH … (scheme=?)` walked a whole scheme despite looking indexed). The plan now seeks `record_id` and filters only the touched set.

- 20 Films, 260 Persons and credits, 320 units and receipts, 40 injected requests; identical normalized digest `566a9b7b4c3253b3`. Claim DELETE/INSERT pairs **560 → 280**. Binding statements 13,920 → 13,390 (41 → 42 drain steps; 731 → 732 batches). The fixture has no explicit external evidence; it measures duplicate native work, not the cost of a bridge expansion.
- The resolver now expands holders via `person_record_by_person` and the evidence PK, not a scan of the denormalized `person_id`. Single-key rejection/reversal, the importer's `claimsOfList` and native-first holder checks already use key lookups. No claim UPDATE in the writers.

**Controlled membership operations, not periodic drain cost.** Offline SQLite 3.45.1, numbered migrations, legacy Person mode, open Film/Person gate. Seed N unrelated TMDB actors, each with one record, native evidence and claim. Add one TMDB actor and one Letterboxd actor with explicit native keys and the same trusted Wikidata bridge. Expand from that bridge with `admitByResolver`, merge by `external_bridge`, then `splitPerson` reverting the merge. Capture `d1Standin` queries and batches and replay each operation in order on its pre-operation copy with foreign keys on and `.stats on`. Sum SQLite Fullscan Steps / VM Steps across statements, including fixed schema probes:

| Operation | N = 1,000 before → after | N = 100,000 before → after | Statements; SQLite changes at 100k |
| --- | --- | --- | --- |
| Resolver | 2,006 / 14,560 → 0 / 602 | 200,006 / 1,400,560 → 0 / 602 | 10 → 10; 0 → 0 |
| Merge | 10,957 / 122,868 → 3,942 / 33,171 | 802,957 / 10,022,868 → 102,942 / 1,122,171 | 51 → 42; 26 → 26 |
| Split | 6,948 / 68,336 → 3,943 / 24,628 | 402,948 / 4,622,336 → 102,943 / 321,628 | 51 → 46; 29 → 29 |

Membership reuses the fenced records and keys, seeks moving tuples instead of concatenating columns, and moves children by the ledger's exact record set. Both sizes had matching before/after contents for records, evidence, claims, merge ledger/members, redirects and revisions. `tests/person-key-claim-plan.mjs` and `tests/canonical-person-membership.mjs` cover plans, duplicate work, orphan cleanup, unrelated claims, split and race rollback.

**Residual:** merge and split each still scan claims once by owner. The PK cannot find an owner's orphan claims through current evidence; removing that sweep changes cleanup. Merge no longer probes evidence per unrelated claim. `readPersonShadow` and the cutover closure also inspect claims by owner; full validation, reconciliation, parity and import inventories deliberately inspect the population. These are diagnostic/operator paths, not a reason for a new index on every ordinary claim write. These counters are **not** D1 billed rows, Worker CPU or production latency. No schema, authority, scheduling or throughput setting changed.
