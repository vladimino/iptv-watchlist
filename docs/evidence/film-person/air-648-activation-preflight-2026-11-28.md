# AIR-648: bounded read-only activation preflight of the FilmAggregateV1 route (PASS)

Captured 28 November 2026, 18:41:59 to 18:42:10 UTC (19:41 Madrid), under the owner's recorded **Read GO** ([AIR-648 comment](https://trello.com/c/zh0cfDWK#comment-6b0b1f3630d487ac6ad7dc3f), relayed on [PR #1100](https://github.com/vladimino/iptv-watchlist/pull/1100#issuecomment-7243975121)). **Production reads only: no write, no route call, no activation, no Access, variable, flag, Task or migration change.** This is the Read GO evidence of the [activation runbook](../../runbooks/film-aggregate-activation.md); it authorizes nothing, and the activation GO is not granted.

## Identity of the run

- **Checkout:** a clean detached checkout of `main` at `05f4c5e73b97a479311eca879c39dc6dfeca1859` (no tracked change; the operator file is identical to `main`). Operator `scripts/film-aggregate-activation-preflight-production.mjs`, git blob `d3d6fe9d3349021af456e7aa19dcf65b2400534b`.
- **Schema pin:** read fresh at 18:41:49 UTC through the operator's own pinned production target and read-only transport: one `SELECT id,version FROM schema_contract LIMIT 3` plus the identity `describe`, exactly one row, version **55**, 2 requests, `rows_written` 0. The pin was a separate read before the run, not taken from a document.
- **Command:** `NODE_USE_ENV_PROXY=1 node scripts/film-aggregate-activation-preflight-production.mjs --expect-version 55 --rows 200000`, run once, no retry, exit **0**.

## Result: `pass`, no blocker, one owner observation

| Item | Observed |
| --- | --- |
| Requests | **48 `SELECT` (2 captures of 24) plus 1 `describe` GET = 49**, as planned |
| Rows read | actual **84 886** against the reserved ceiling **2 217 300**; `rows_written` **0** |
| Schema | one `schema_contract` row, version 55 (equal to the pin) |
| Required indexes | `tmdb_retirement_decision_movie` (0040) and `film_redirect_by_target` (0043): present, exact definition |
| Migration objects | all 0039, 0041 and 0042 objects of the chain present |
| Film/Person marker | `open`, generation 2 (no route blocker) |
| Two captures | equal; the ratings marker was stable around the G1 measure (observed equality, not an atomic proof) |

### G2 dispositions (markers and sections, per the runbook)

| Marker / state | Observed | What the section does |
| --- | --- | --- |
| ratings | `d1`/`open`, generation 4781 | `personal` and ratings coverage served |
| prediction | `d1`, writes **`held`**, generation 49373, profile generation 0 | `predictions` section is served (it reads mode and generation); **the readiness evidence needs writes `open`, so `predictionReady` is P1 `unknown`: observation `readiness_unproven:prediction_marker_held`, needs the owner's disposition (not a route blocker; not a negative)** |
| owner review | `d1`, writes `open`, generation 1 | `display_title` served |
| published EPG | `d1`/`open`, generation 523, programme run present (digest only), generation row present | `availability` served |
| Watchlist source | `d1`, writes `open`, generation 3 | membership served |
| Watchlist pointer/snapshot | version 9, 391 films, 391 members counted (not over cap), complete snapshot, drained version 9, lag 0 | membership possible; the unresolved-ids predicates of a **negative** are deferred to the scoped smoke |
| Watchlist projection authority | `sync`, generation 1, baseline version 4 | reported only |
| Active prediction profile | exactly one, version 2, lineage readable | evidence certifiable when the prediction marker allows |

### Bounded counts and G1 (a new baseline for the activation window)

`film` 13 991, `film_metadata` 420, `film_external_id` 14 852, `canonical_write_receipt` 4 661 (these four are covered by the AIR-603 window evidence), `tmdb_retirement_decision` 4 and `film_redirect` 15 (**not** covered: a new baseline, not proof of preservation across the window); none over its cap. G1 size-only measure: 2 271 fact records in 2 271 part rows, at most 1 part and 2 467 bytes per record, none over 8 parts or 480 000 bytes, one etag, 2 524 214 bytes in all; link index 3 parts, 128 630 bytes (cap 40 parts, 2.4 MB), one etag. No `discovery_cap` case exists today.

## Limitations

The report holds counts, states, booleans and digests only (no id, key, rating or body). Two equal captures are observed equality, not an atomic proof. The ceiling is a reservation; settlement detects, not prevents, a scan. No `EXPLAIN QUERY PLAN` was run (the transport refuses it); the plans are asserted offline and the live index definitions were read back exactly. The effective edge Access configuration and the deployed `ADMIN_ACCESS_AUD`, `ADMIN_OWNER_EMAIL` and `MCP_ACCESS_TEAM_DOMAIN` were **not** read (G6 remains open), nor any smoke telemetry. This capture is a dated observation of one moment; present state is read live again before any activation.
