# AIR-812: D5b deployment compatibility and old-version exclusion proof (ADR 0244 node D5b), 6 Dec 2026

**Status:** read-only observation (L0). **This is not a GO, an activation, a migration apply, a flag, a catch-up or a Scheduled Task.** Every value is dated and must be re-read before any mutation (D5c, AIR-813). No production write was made: every D1 statement was a `SELECT` with `rows_written` 0; no Worker, Workflow, flag or Task was touched; no redeploy.

Verdict: **PASS for the compatible inert off state; CONDITIONAL for old-version exclusion** (the serving side is proven; the in-flight side is a freshness boundary D5c must re-read, see "Old-version exclusion"); **NOT PROVEN, with a safe re-check plan, for the carried occurrence-lookup cost** (the live objects it needs do not exist yet).

## Observations (15:07-15:12 UTC)

| Item | Observation | Source and limit |
| --- | --- | --- |
| Code | D5a [#1288](https://github.com/vladimino/iptv-watchlist/pull/1288), merge `6bde5bcf5febb13b6876c82d9c53766b1dcfd638` (16:00:18 Madrid, 15:00:18 UTC) is `origin/main` HEAD at the read; `git merge-base --is-ancestor` true; no commit after it | `git fetch origin main` |
| CI/CD | run `47664205222`, workflow `CI/CD`, head `6bde5bcf…`, `completed` / `success`, 15:00:21 to 15:04:55 UTC | GitHub Actions run GET; the four jobs are recorded as 4/4 SUCCESS on the card |
| Deployed | the newest deployment `4df79c49-a580-476a-a66d-6c461d73245f` (15:04:50 UTC, message "AIR-811 … (#1288)") serves **one version `b28e2841-5609-408d-b003-49576c12a675` at 100%**, strategy `percentage`; version no. **1265**, created 15:04:49 UTC | Cloudflare deployments GET and versions GET for Worker `iptv` |
| Compatible boundary | version 1265 is the first version containing the D5a consumer. Every earlier version (no. 1264 and below, newest `76e0feec…` 12:43 UTC) lacks it. Each of the ten newest deployments is a single version at 100%, so no split deployment (two versions at once) occurred in 6 Dec 2026 08:34-15:04 UTC | deployments list (10 newest) plus linear `main` history. Older deployments were not listed here |
| Workflows | `running`, `queued`, `waiting`, `paused`, `waitingForPause`, `errored` instances of all six Workflows (`iptv-discovery`, `iptv-epg`, `iptv-producer`, `iptv-letterboxd`, `iptv-prediction-start`, `iptv-catalog-enrichment`): **none live**; one `errored` terminal instance `pw_21521c01_21` of `iptv-producer`, created 17 Nov 2026 on version `53dbe6fc…` (terminal, not a serving instance) | Cloudflare Workflows instances GET at about 15:09 UTC (first page of 50 per status; each status returned 0 or 1). The response carries `version_id` per instance, which closes the attribution gap of the AIR-622 gate 2 for listed instances. One instant, not proof of absence afterwards |
| Feature flags | 26 registered, 2 set (`MONITOR` `on`, `MONITOR_TRANSPORT` `telegram`); no catalog-enrichment or universal flag is a Worker binding. `universal_enabled` is a D1 column (below), not a registered flag | `feature_flags` MCP read, 15:08:10 UTC, `storage: not_accessed` |
| Schema | `schema_contract` version **58**; the repository chain is at 0066, so 0059 to 0066 are not applied in production | D1 `SELECT`, `rows_written` 0 |
| Staged D5a objects | **none present**: no `catalog_enrichment_catchup` table, no `catalog_enrichment_film_present` trigger, no `universal_enabled` column (`catalog_enrichment_control` columns: `id`, `state`, `generation`, `revision`, `updated_at`, `updated_by`), the `enrichment_signal` kind CHECK has no `present` | `sqlite_master` and `pragma_table_info`. Only `enrichment_signal_by_state` and `catalog_enrichment_scope_disabled` of the staged list exist, both from the active chain |
| Control state | `catalog_enrichment_control`: `active`, generation 1, revision 2 (set 28 Nov 2026 by the AIR-607 operator); legacy scoped paths active | D1 `SELECT` |
| Legacy backlog | `enrichment_signal`: `admitted`/`consumed` 13, `anchor_changed`/`consumed` 13, `anchor_changed`/`pending` 928 | D1 `SELECT` |

## Compatible off state

The deployed consumer reads the capability of the whole staged object set (`readUniversal` in `src/catalog-enrichment-store.js`): none present is `absent` (the scoped behaviour, `enabled` false), all present is `present`, any partial or failed read is `malformed` or `unavailable`, and the last two return `universal_malformed` / `universal_unavailable` without selecting the legacy guard. The live object set is **entirely absent**, so version 1265 is on the `absent` branch: legacy scoped paths run exactly as before D5a. The offline suite at the delivered HEAD passes (`node tests/catalog-enrichment-universal.mjs`, output `catalog enrichment universal (AIR-811) ok`), including the `absent` / `present` / `malformed` / `unavailable` distinctions. That is a code proof, not a production behaviour claim: no producer run after 15:04:50 UTC was observed here, and this report does not claim one (no tick was started or waited for).

## Old-version exclusion

Proven:
- **Serving:** exactly one version, 1265, receives traffic at 100% (single-version deployment). No older version is serving through the deployment record.
- **Workflows:** no live instance of any of the six Workflows at the read; the one `errored` instance is terminal and 3 weeks old.
- **Trigger precondition:** the staged trigger and column are not applied, so no older code can yet meet a `present` inbox row or `universal_enabled` set. The apply order is therefore still open for D5c to take.

Not proven, stated as the freshness boundary (not a PASS for D5c):
- The deployment record does not prove that no request of an older version is still in flight, and the Workflow instances API shows no instance after the read. Elapsed time alone is not evidence. D5c must (1) re-read the 100% version and the deployment list immediately before the apply and require version 1265 or a later descendant of `6bde5bcf…` that still contains D5a (`git merge-base --is-ancestor` plus the version annotation); (2) list every page of every nonterminal Workflow status including `waitingForPause`, `rollingBack`, require none whose `version_id` is older than 1265, or wait for the single named instance to end; (3) hold merges and deploys between that read and the readback of the apply (a deployment in the interval stops the stage; it is not silently re-pinned); (4) take any rollback to a version below 1265 after `universal_enabled` is set as a compatibility break, not a recovery. This mirrors the five gates of the [AIR-622 package](../identity-evidence/air-622-writer-activation-package-2026-11-28.md); an in-flight HTTP bound is still undocumented.
- Every merge to `main` redeploys, so the pin above ages. It was fresh at 15:04:50 to 15:12 UTC only.

## Carried limit: occurrence lookup cost against the expected backlog

The D5a fixture (1500 pending lids, 200 redirected) cannot be compared with the production backlog from live data, because the objects the lookup uses are **not present**: the `watchlist_discovery_ack_due` index and its acknowledgement table (frozen held DDL 0058/0059, applied offline only) do not exist, and `film_redirect` is the only live piece (15 rows, 14,779 Films). The live pending set is therefore **zero by absence, not by measurement**, and the offline fixture is not live schema evidence. The only live backlog figure is 928 pending `anchor_changed` legacy signals, which are not occurrence lookups. Nothing is claimed about index plan or access budget on production.

Safe re-check plan before activation (no new queue, no quota): after the numbered migration that creates the acknowledgement objects is owner-approved and applied, one read-only `SELECT count(*)` of due pending rows and of `film_redirect` rows, plus `EXPLAIN QUERY PLAN` of the lookup statement against the live schema (expect the `watchlist_discovery_ack_due` index, the unique trusted-claim index and the redirect primary key; no scan of claims, redirects or Films). If pending lids exceed the fixture (1500) or redirects exceed 200 by a factor that changes the linear cost, extend the fixture to the measured size and measure statements and `rows_read` offline first. This is a precondition for D5c, recorded here; the lookup stays bounded to one call per drain iteration by code.

## D5c handoff (AIR-813 stays a separate owner gate)

D5b conclusion for the owner: the inert deploy is serving alone, the live schema is on the `absent` branch, and no staged object or flag is applied. Before any mutation D5c re-reads, in order: `origin/main` and the 100% version (1265 or a descendant containing D5a), schema contract (58 expected; any change is a stop), absence of the staged objects (apply order of decision 9: trigger and column before `universal_enabled`), `catalog_enrichment_control` generation/revision, the Workflow instance list with `version_id`, and the pending-lookup measurement above. A deploy, merge, Task run or producer tick in the interval invalidates the pins.

## Limits

One instant of reads, first page of each listing, no Worker log read, no HTTP in-flight bound, no live producer run observed, no live occurrence-lookup measurement. No production write, flag, migration, Task, retry, reset or redeploy was made.
