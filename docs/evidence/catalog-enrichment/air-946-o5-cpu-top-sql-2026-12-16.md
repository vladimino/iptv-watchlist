# AIR-946 O5: Worker CPU, top SQL and the corrected O1–O4 map

16 Dec 2026, read-only. Source: Cloudflare GraphQL Analytics through the Cloudflare API connector: `workersInvocationsAdaptive` (script `iptv`) and `d1QueriesAdaptiveGroups` (database `iptv`, 3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb). No D1/R2 read, no SQL against the database, no forced workload. All figures are sampled Analytics estimates. Billing is the authoritative total and was not readable (below). This is interim evidence, not O5 acceptance.

## Corrected O1–O4 map

An earlier card comment attributed #1569 to O2/O3. That was wrong: #1569 is the AIR-937 Finds projection. Merged PRs, titles checked against GitHub:

| Slice | Delivered |
|---|---|
| O1 `person_key_claim` scan | [#1499](https://github.com/vladimino/iptv-watchlist/pull/1499) |
| O2 repair wakes | [#1549](https://github.com/vladimino/iptv-watchlist/pull/1549) grouping, [#1552](https://github.com/vladimino/iptv-watchlist/pull/1552) migration 0077, [#1558](https://github.com/vladimino/iptv-watchlist/pull/1558) per-pair seeks on the applied index |
| O3 identity conflict seek | [#1560](https://github.com/vladimino/iptv-watchlist/pull/1560) |
| O3b CAS and schema probes | [#1570](https://github.com/vladimino/iptv-watchlist/pull/1570) |
| O3c cast read | [#1574](https://github.com/vladimino/iptv-watchlist/pull/1574), measured, reader unchanged |
| O4a resolver archive counts | [#1571](https://github.com/vladimino/iptv-watchlist/pull/1571), resolver preflight only |
| O4b/O4c EPG live-claim window | [#1592](https://github.com/vladimino/iptv-watchlist/pull/1592) measurement, [#1600](https://github.com/vladimino/iptv-watchlist/pull/1600) and [#1620](https://github.com/vladimino/iptv-watchlist/pull/1620) migration 0081 |

Two statements in an earlier comment are corrected: the 50 to 10 statements and 2,250,000 to 450,000 Fullscan Steps figure belongs to the intermediate grouped O2 shape (not 2,175,000), and "one SCAN per round" does not describe the current source wake, which seeks the 0077 index. VM and Fullscan steps are offline fixture counts, not billed reads.

## Worker CPU, script `iptv`, by event type (ms, UTC days)

| Day | fetch | rpc | cron | Total |
|---|---:|---:|---:|---:|
| 12 Dec | 562,834 (2,872 req) | 700,096 (1,543) | 26,524 (859) | 1,289,454 |
| 13 Dec | 549,617 (436) | 647,124 (293) | 26,770 (859) | 1,223,512 |
| 14 Dec | 174,774 (398) | 804,262 (475) | 27,665 (859) | 1,006,703 |
| 15 Dec | 828,418 (912) | 876,736 (665) | 124,580 (875) | 1,829,734 |
| 16 Dec, partial, later query than the 494,202 ms daily figure quoted earlier, so more hours | 19,407 (136) | 296,064 (232) | 197,968 (484) | 513,439 |

Columns are the provider's raw `eventType` labels: `fetch`, `rpc`, `cron`. Which invocation or Workflow an `rpc` row belongs to is unverified, and this slice does not split it further. Cron CPU per invocation: 12–14 Dec about 31–32 ms, 15 Dec about 142 ms, 16 Dec partial about 409 ms. The 16 Dec row is a partial day whose end time was not recorded; it is not comparable with a full day. That rise is real in this sample and is not explained here; it overlaps the Discovery stall (AIR-952) and the 0081 apply, so it is neither credited nor blamed on a slice.

Units agree with Billing (43.43M ms over 18 Nov–14 Dec is about 1.61M ms/day). 12–15 Dec average about 1.34M ms/day against about 1.0M ms/day implied by 30M ms/30d. 15 Dec x30 is about 54.9M ms, illustrative, not a forecast. Windows, composition and source differ from Billing, so no causal claim is made that O2–O4 did or did not change CPU. Population, sampling and coverage of the GraphQL series (HTTP, cron, Workflow/RPC, script and account scope) are not documented by the provider to this session; the series is a sample, not Billing.

## Top SQL on 15 Dec: query metadata

One query, `d1QueriesAdaptiveGroups` on database `iptv`, filter `date: "2026-12-15"` (one UTC day), grouped by the `query` dimension, ordered by `sum_rowsRead_DESC`, limit 12, fields `count`, `sum{rowsRead rowsWritten queryDurationMs}`. It ran on 16 Dec after the 07:49 UTC CPU read; the exact end timestamp was not recorded. Figures are the provider's sampled aggregates, shown to two decimals in millions. Statement text was cut to 160 characters when read, so families are grouped by visible prefix, not by a fingerprint. The query was not repeated and no older window was fetched.

**The day straddles the fixes it is used to judge.** #1570 merged at 09:25:59 UTC and #1571 at 10:04:47 UTC on 15 Dec (deployment is later than merge and was not read here); Discovery stalled at 17:46 UTC and 0081 applied at 19:12 UTC. The counts below are therefore observed mixed-window cost, not a post-delivery residual. Residual attribution after delivery is unknown. A statement missing from a top-12 list is not proof that O1 or O2 is accepted in production.

| Executions | Rows read | Statement family (visible prefix) |
|---:|---:|---|
| 2,342 | 59.64M | `film_person_authority` marker read |
| 187 | 38.51M | `discovery_observation` archive `NOT IN` count |
| 361 | 32.72M | `INSERT INTO film_person_cas` guard |
| 29,718 | 29.80M | `sqlite_master`, Film/Person table inventory |
| 9,658 | 28.99M | `schema_contract` plus `sqlite_master` check |
| 26,189 | 26.32M | `catalog_enrichment_control` pragma and `sqlite_master` |
| 5,770 | 21.53M | `film_external_id` by `film_id IN json_each` |
| 10,578 | 21.29M | `sqlite_master`, discovery tables |
| 18,520 | 18.49M | `sqlite_master`, watchlist wake objects |
| 17,256 | 17.23M | `sqlite_master`, eight-name probe |
| 2,904 | 17.10M | `film_external_id` by `value IN json_each` |
| 76 | 16.95M | marker and `schema_contract` |

The twelve are about 328.57M of the day's 547.3M rows read (60%). The six `sqlite_master` shapes are 111,919 executions and 142.12M reads (26%).

## Current code paths (offline check, `origin/main` cbeb031)

This is a read of the current source, not evidence that a path caused the measured calls or that it is avoidable. No SQL was run.

| Family | Current callers | Disposition |
|---|---|---|
| Film/Person table inventory | `src/film-person-authority.js` (positive answer reused inside an operation-scoped `env.gateReuse`, marker, fence and baseline rows always read fresh); `scripts/film-search-serving-harness.mjs` is a harness | Whether the production callers of the 15 Dec executions ran inside a reuse scope is unknown. Owner: Person stream (AIR-764), not duplicated here |
| `canonical_write_receipt` check | `src/canonical-receipts.js` (`keyedColumn` reuses a positive answer; the version-plus-count read is separate) | Reuse on the second shape not verified. Unknown |
| Discovery table probe | `src/discovery-authority.js` | Unknown, not examined for reuse |
| Watchlist wake objects | `src/watchlist-d1.js`, `src/watchlist-discovery-ack.js` | Unknown, not examined |
| Capability probe | `src/catalog-enrichment-store.js` `CAPABILITY_SQL` (positive reuse inside `gateReuse`; control row read fresh by design) | Reuse confirmed in code; production share unknown |
| Archive count | `ledgerArchive` in `src/discovery-authority.js` stays reachable through the default and whole `readLedger` and `streamActiveLedger`; the resolver preflight in `src/discovery.js` passes `archiveCounts:false` | The 187 calls are not attributed to a caller. Not shown to be avoidable |
| `film_person_cas` guard | The exact footprint scope is an operator guard per the O3b evidence | The truncated statement is not identified with that shape without a fingerprint |
| Marker read | Direct SQL owner of the `film_person_authority` marker: `IDENTITY_SNAPSHOT_SQL` in `src/film-aggregate-resolver.js`. `src/availability-reader.js` has its own `MARKER_SQL`, which reads `published_epg_authority`, not `film_person_authority`; it reaches the Film/Person marker only indirectly, through the shared resolver (`resolveFilmIdentityBatch`). Other callers of the resolver were not enumerated | Which caller issued the 2,342 executions is unknown: matching a truncated prefix does not identify the expensive query, and an indirect caller is not the SQL owner. Owner of the read side to be named before any slice |
| `film_external_id` lookups | Outside the #1560 conflict-seek statement; callers not enumerated | Unknown |

## Earlier unknowns, preserved

Not examined by AIR-946 and not claimed fixed: `published_epg_show` full reads and deletes (existing indexes from migration 0036 cover the by-match delete and the scheme/value lookup, see [AIR-579 evidence](../d1-migration/air-579-0036-apply-2026-11-23.md); current production cost unknown), runnable counts, bulk `film_external_id` lookups, the random admission pick, health and monitor polls. Disposition for all: unknown.

## Availability

| Observation | Status |
|---|---|
| D1 daily rows read/written | Available, used |
| Worker CPU by raw event type | Available, used |
| Top SQL by statement | One query run on this connector (above); not repeated. The earlier Controller query was refused on a different path |
| Account-wide Billing | Not available: `GET /accounts/{id}/billing/usage` returned 403, scope `billing:read` not granted. No further Billing or API request is needed. An owner Billing export would supply it |
| Per-unit cost and throughput | Not collected, and not established as obtainable. Candidate useful-work denominators, not verified returned fields: completed published EPG generations; durably settled Discovery observations or chunks (progress counted apart from retries); committed Catalog Enrichment parts; successfully committed Letterboxd units. For each, the source and the field are unknown until read from the documented status contracts or retained run-summary evidence; no new live MCP call, no new counters and no production data read were made for this note. Without top SQL per comparable window, cost per unit is an aggregate, not a statement attribution |

## Next steps

1. Bounded offline caller and disposition check of the named candidates (schema probes, the archive count caller, the marker read), coordinated with the owning streams. The table above is the first pass. Person AIR-764 A/B work is not duplicated. No broad audit, no SQL against D1, no implementation authorization.
2. Separately, natural comparable-window acceptance after Discovery recovers: useful work against aggregate rows read and CPU, excluding the outage, catch-up and migration effects.

O5 stays open. This document makes no causal CPU-savings claim and no quota acceptance.

## Archive-count opt-out for readers that ignore `archive` (offline, inert)

16 Dec 2026, Controller decision variant A on the card. `readLedger` in `src/discovery-authority.js` now honours an explicit `archiveCounts:false` on every branch: the descriptor, a ledger above `READ_CAP` without a descriptor, and the whole-document read at or under `READ_CAP`. Before, the opt-out applied only with `descriptor:true`. The gate, fences, rows and their parsing, and so their authority, fence and parse errors, as well as writes and the R2 item stream, are unchanged. An error that could come only from one of the deliberately omitted archive statements is intentionally not observed. A skipped answer is `archive:null`, not zero. `streamActiveLedger` (the status walk) is unchanged and keeps the exact counts.

No caller is switched in this change, so runtime behaviour is unchanged: the resolver preflight already passed the option, and every other caller passes none. The recovery callers (`:2189`, `:2212` read only `programmeRunId`) and `ledgerDescription` are not touched. They sit in the area that PR #1663 changes; integration waits for it and needs proof of semantic parity, and no caller is shown to be a hot D1 path. The 38.51M of 15 Dec is the observed total of the whole archive-count family on a mixed-window day; attributing all of it to the selected callers is hypothetical. It is neither a measurement of those callers nor a forecast or causal saving.

Offline test `tests/discovery-ledger-archive-optout.mjs` (Worker `loadJSON`, D1 stand-in, migrations through the chain): with the option, 0 of the three archive statements on the resolver chunk, on a whole-document read (1 active row) and on a 20,001-row ledger above `READ_CAP`; without it, 3 of 3 on each, with the exact counts; the same rows and shape with and without the option; a real `descriptor:true` read without the option still issues all three; `streamActiveLedger` still issues all three even when passed `archiveCounts:false`; a malformed active payload is refused the same way with and without the option and issues no archive statement with it; a generation, programme or transfer-epoch change between the opening and closing authority read refuses with `discovery_fence`, and a non-D1 or held marker with `discovery_unavailable`, with and without the option on both branches; the R2 item stream and wrapper (stand-in, no D1 binding) are identical with and without it. The authority and fence assertions are parity checks and pass on the previous code too; the archive-statement assertions fail on it. Focused ADR 0261 recovery tests belong to the later caller integration on delivered #1663. The new assertions fail on the previous code. Statement counts are on fixtures, not billed reads.

## Archive-count opt-out for the two interrupted-recovery ledger reads (AIR-946 O4a, after #1663)

Both live-ledger reads of interrupted Discovery recovery (`recoveryLateVeto` and `interruptedRecoveryFacts`, `src/discovery.js`) read only `source.programmeRunId`. They now pass `archiveCounts:false` and keep `item:()=>null`, so the ledger read and payload parsing are unchanged; `descriptor:true` is not used, the descriptor, the fence and `streamActiveLedger` are untouched.

`tests/discovery-recovery-archive-optout.mjs` (core) runs both real callers through the Worker `loadJSON` on a D1 stand-in against the same state, A (the same source with the option stripped) and B (the current source). It seeds a valid interrupted record with its own hop-marked `cheap_pass` status and asserts the facts verdict (`permit/reason/cause/budget/proof`, eligible with proof `cheap_pass`) and the late veto. For eligible, generation mismatch, malformed payload, held marker, transfer `loading`, generation/programme/transfer-epoch drift during the read (the injected change is asserted to fire) and an R2 (no D1) read, the outcomes and the ordered non-archive statements with their binds are equal A/B, A issues 3 archive statements per ledger read where it reaches the read, and B issues none. A failing archive COUNT refuses A (`authority_unavailable`) and never occurs in B, which stays eligible; a failing non-archive statement still refuses both. These are statements counted in a stand-in, not billed rows.

`tests/discovery-same-generation-e2e.mjs` now forwards `archiveCounts:false` to the routed read and asserts that the real recovery hop (eligible same-generation takeover, proof `same_generation_unfinished`) issued both live-ledger reads with the opt-out and the item stream, and ran archive counts only for reads that did not carry it. The harness still does not forward the item stream or the resolver preflight's descriptor read; those are covered by the tests above and `tests/discovery-ledger-archive-optout.mjs`. The existing ADR 0261 and prior-generation tests pass otherwise unchanged. No production read or write was made.
