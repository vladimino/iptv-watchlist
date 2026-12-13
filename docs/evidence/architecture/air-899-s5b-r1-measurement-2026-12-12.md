# AIR-899 S5b-R R1: actual-D1 reader workload measurement (phase R1 execution evidence)

12 December 2026 (captured 2026-12-12T15:37:41.111Z / 16:37 Madrid), production D1 database `iptv`,
phase R1 of the [S5b measurement runbook](../../runbooks/film-search-measurement.md), executed under the
scoped owner GO recorded on [AIR-899](https://trello.com/c/dBmAI1Jw#comment-6b1d65be03ce161f898cadcd)
after delivery PASS of [#1468](https://github.com/vladimino/iptv-watchlist/pull/1468) (Controller
[DELIVERY PASS / R1 START](https://trello.com/c/dBmAI1Jw#comment-6b1d680bc2a925e03db17eef)). Envelope:
[air-899-s5b-r1-go-envelope-2026-12-12.md](air-899-s5b-r1-go-envelope-2026-12-12.md) at `03afccd8`
(merged via squash `0322c484`). Exact phase-R statements digest
`fabc7735234291f8a787d910131988dbfc731f401b0bbadf9c1e8a7d57bccfad`, caps 2,000,000 rows_read/statement,
10,000,000 total, 5,000 ms/statement, 120,000 ms total. Offline kit preparation is historical; this is
the first actual-D1 reader measurement.

## Procedure fidelity

Target identity was verified before any statement (database `iptv`, uuid
`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, matching `wrangler.jsonc`). The 11 pinned phase-R statements ran
in emitted order, **one request per statement, no retries**, with the kit's `verify-step` holdpoint after
each: every response carried provider meta proving `rows_written = 0`, every statement stayed inside its
per-statement caps, and the operator-accumulated totals stayed far inside the cumulative caps, so no
statement was ever sent past a threshold. Whole-bundle `verify` re-checked the digest pin, all shapes and
caps and stop rules: **ok, no refusals, no stops**. Schema read back **73** (expected applied production
pin). No production write, schema change, flag, Task, shadow, backfill, reader/route/UI activation or
Access change was performed. Results below hold counts, plan words and provider work only — no title,
alias, query term or film identifier left the database (terms derived inside SQL).

| Statement | rows_read | ms | rows_written |
| --- | --- | --- | --- |
| schema | 1 | 0 | 0 |
| index_coverage | 1,054,830 | 507 | 0 |
| explain_tier1_exact | 0 | 0 | 0 |
| explain_tier2_prefix | 0 | 0 | 0 |
| explain_tier3_gram_hot | 0 | 0 | 0 |
| explain_tier3_gram_rare | 0 | 0 | 0 |
| explain_token_prefix | 0 | 0 | 0 |
| explain_sort_walk | 0 | 0 | 0 |
| explain_probe_by_film | 0 | 0 | 0 |
| selectivity_count_hot | 182,752 | 16 | 0 |
| class_counts | 868,482 | 95 | 0 |
| **Total** | **2,106,065** | **619** | **0** |

Provider `duration` values are summed raw and rounded for the table/totals by `verify` (619 ms). EXPLAIN
statements report `rows_read = 0` with plan rows only, as expected for D1 EXPLAIN QUERY PLAN.

## Measured state

Index coverage against the catalog at capture: **15,330 Films**, 15,330 sort rows, **0** Films without
sort, 240,712 term rows (18,585 name / 170,421 gram / 51,706 token), **0** orphan term rows, **0** orphan
sort rows. Populated-index assumption of AIR-877 holds for this read.

Bounded hottest-gram selectivity count: **501** (exactly `setMax` 500 plus one) — the count itself stays
bounded.

Per-query-class candidate counts (not ordered parity):

| Class | Distinct Films |
| --- | --- |
| exact hottest name | 3 |
| prefix of hottest name | 1 |
| hottest gram (driver) | 2,204 |
| hottest gram (name-LIKE oracle) | 2,204 |
| rarest gram | 1 |
| hottest token prefix | 2,137 |
| browse (named sort) | 15,330 |
| unnamed sort | 0 |
| watchlist browse | 381 |

Driver and name-LIKE counts for the hottest gram are equal (**candidate-count agreement** for one derived
term). That is **not** ordered sequence parity; R2 owns that proof.

## Driver plans (first plan line = driver; later lines = measurement derivation)

Every reader driver shape used its index / covering index / primary key. No driver line was an unindexed
`SCAN film_search_term`. Driver temporary B-trees: none. Temporary B-trees appear only on SQL-side term
derivation subqueries (hottest/rarest posting selection) and are the measurement's own cost, reported
separately from the driver verdict.

| Statement | Driver detail | Driver indexed | Derivation temp sort |
| --- | --- | --- | --- |
| explain_tier1_exact | `SEARCH film_search_term USING PRIMARY KEY (kind=? AND term=?)` | yes | yes (derivation only) |
| explain_tier2_prefix | `SEARCH … PRIMARY KEY (kind=? AND term>? AND term<?)` | yes | yes (derivation only) |
| explain_tier3_gram_hot | `SEARCH … PRIMARY KEY (kind=? AND term=?)` | yes | yes (derivation only) |
| explain_tier3_gram_rare | `SEARCH … PRIMARY KEY (kind=? AND term=?)` | yes | yes (derivation only) |
| explain_token_prefix | `SEARCH … PRIMARY KEY (kind=? AND term>? AND term<?)` | yes | yes (derivation only) |
| explain_sort_walk | `SEARCH film_search_sort USING COVERING INDEX film_search_sort_order (unnamed=?)` | yes | no |
| explain_probe_by_film | `SEARCH film_search_term USING INDEX film_search_term_by_film (film_id=? AND kind=?)` | yes | no (list subquery scans `film_search_sort` to pick ≤80 film ids — measurement fixture shape, not the probe driver) |

## Disposition (findings for R2; no new product gate)

- **Plans.** Driver shapes are indexed on live D1. Derivation temp sorts are expected measurement cost.
  No material plan regression requiring an unconditional fix before R2; R2 may proceed to a separate
  harness GO with this evidence. Proportionate follow-up remains available if later traversal shows
  material regression (ADR 0243 / standing procedure).
- **Candidate sizes vs provisional defaults.** Hottest gram posting **2,204** and hottest token prefix
  **2,137** both exceed provisional `FILM_SEARCH_SET_MAX` (500), so a set plan would not be chosen for
  those dense classes; `workBound` (200) remains the walk raw-driver budget. Changing either default is a
  separate reviewed change with this measurement cited — **not** authorized here and not turned into a
  product cap by the measurement.
- **Bounded count.** `selectivity_count_hot = 501` confirms the reader-bounded count stays capped.
- **Coverage.** Zero orphans / full sort coverage at 15,330 Films — R2's populated-index assumption is
  supported by this read.
- **R2 next.** Separate scoped GO still required: dark `searchFilms` / `filmSearchResponse` unchanged;
  full cursor traversal to exhaustion (including empty continuations); driver vs probe/hydration
  accounting; exact ordered parity vs oracle on one dataset. Binding choice (production read-only vs
  explicitly authorized shadow) is presented with this R1 evidence; neither is authorized by this
  document. Domain sorts/filters stay typed `unavailable` until their domains are ready.

No shadow, activation, schema, flag, Task, Access or production write was performed. Code/docs rollback
does not revert D1 data.
