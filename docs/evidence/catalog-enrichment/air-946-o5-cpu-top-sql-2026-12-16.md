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

`rpc` is the Worker-to-Worker/Workflow entrypoint class; this slice does not split it further. Cron CPU per invocation: 12–14 Dec about 31–32 ms, 15 Dec about 142 ms, 16 Dec partial about 409 ms. The 16 Dec row is a partial day whose end time was not recorded; it is not comparable with a full day. That rise is real in this sample and is not explained here; it overlaps the Discovery stall (AIR-952) and the 0081 apply, so it is neither credited nor blamed on a slice.

Units agree with Billing (43.43M ms over 18 Nov–14 Dec is about 1.61M ms/day). 12–15 Dec average about 1.34M ms/day against about 1.0M ms/day implied by 30M ms/30d. 15 Dec x30 is about 54.9M ms, illustrative, not a forecast. Windows, composition and source differ from Billing, so no causal claim is made that O2–O4 did or did not change CPU. Population, sampling and coverage of the GraphQL series (HTTP, cron, Workflow/RPC, script and account scope) are not documented by the provider to this session; the series is a sample, not Billing.

## Top SQL on 15 Dec (UTC day, one bounded query)

Dataset `d1QueriesAdaptiveGroups`, top 12 by `rowsRead`, statement text truncated to 160 characters, so grouping by shape is approximate. These 12 statements are about 328.6M of the day's 547.3M rows read (60%).

| Executions | Rows read | Statement family |
|---:|---:|---|
| 2,342 | 59.64M | `film_person_authority` marker read (about 25k reads per execution) |
| 187 | 38.51M | `discovery_observation` archive `NOT IN` count |
| 361 | 32.72M | `INSERT INTO film_person_cas` footprint guard |
| 29,718 | 29.80M | `sqlite_master` probe, Film/Person tables |
| 9,658 | 28.99M | `schema_contract` plus `sqlite_master` check |
| 26,189 | 26.32M | `catalog_enrichment_control` pragma and `sqlite_master` capability probe |
| 5,770 | 21.53M | `film_external_id` by `film_id IN json_each` |
| 10,578 | 21.29M | `sqlite_master` discovery table probe |
| 18,520 | 18.49M | `sqlite_master` watchlist wake triggers |
| 17,256 | 17.23M | `sqlite_master` eight-name probe |
| 2,904 | 17.10M | `film_external_id` by `value IN json_each` |
| 76 | 16.95M | `film_person_authority` and `schema_contract` marker |

Reading this against the delivered slices (statement shape, not a fingerprint match):

- Schema probes: the six `sqlite_master` families total about 111,900 executions and 142.1M reads (26% of the day). Residual, not fixed. #1570 removed the repeated walk on some paths; these callers remain.
- Archive count: 187 executions on 15 Dec still run. #1571 skips it only on the resolver preflight, so another caller remains (not identified here).
- `film_person_cas` footprint: 361 executions on 15 Dec. #1570 attributed this to the historical operator; that attribution is now unproven and needs a caller check.
- `film_external_id` lookups: two other shapes, 38.6M reads, outside the #1560 conflict seek. Unknown.
- Not in the top 12: `person_key_claim` and the repair-wake statements. Consistent with O1–O2 having worked on 15 Dec. A later window may differ.

## Availability

| Observation | Status |
|---|---|
| D1 daily rows read/written | Available, used |
| Worker CPU by event type | Available, used |
| Top SQL by statement | Available through `d1QueriesAdaptiveGroups` on this connector; one query run, not repeated. The earlier Controller query was refused on a different path and was not retried |
| Account-wide Billing | Not available: `GET /accounts/{id}/billing/usage` returned 403, scope `billing:read` not granted. Permissions were not changed. An owner Billing export would supply it |
| Per-unit cost and throughput | Not collected here; needs natural counters over comparable windows |

## Next step

Wait for natural Discovery recovery, then compare comparable intervals of useful work against aggregate rows read and CPU, excluding the outage, catch-up and migration effects. The next evidence slice follows a material new result. Candidates for a narrow slice, each needing a caller check and a measured opportunity first: the residual schema-probe callers, the remaining archive-count caller, and the `film_person_authority` marker read.
