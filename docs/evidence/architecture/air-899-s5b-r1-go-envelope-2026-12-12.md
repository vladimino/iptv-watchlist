# AIR-899 S5b-R R1: production read-only GO envelope (prepared, awaiting scoped owner GO)

Date: 2026-12-12 (offline preparation only — no production statement was executed or is authorized by
this document). Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Procedure: phases R1 of the
[film-search measurement runbook](../../runbooks/film-search-measurement.md). Kit pin:
`scripts/film-search-measure.mjs` / `tests/film-search-measure.mjs` on `main` SHA
`c12a2e241bb208c0f7296a578f92277ed6a8488a` (AIR-877 sanitized backfill evidence merge). Prerequisites
COMPLETE: [AIR-877](https://trello.com/c/2VbBwzmE) Done (production index backfill and aggregate zero
parity), [AIR-809](https://trello.com/c/s6zWcXfD) dark reader delivered. Writer phases W1/W2 stay on
[AIR-878](https://trello.com/c/4GJhyRxo) and are **not** repeated here.

## Offline preparation readback (this PR)

| Check | Result |
| --- | --- |
| `node scripts/film-search-measure.mjs emit-sql R` | phase `R`, `readOnly: true`, `notAGo: true`, **11** steps |
| Statements digest | `fabc7735234291f8a787d910131988dbfc731f401b0bbadf9c1e8a7d57bccfad` (matches `tests/film-search-measure.mjs` pin) |
| Statement order | `schema` → `index_coverage` → `explain_tier1_exact` → `explain_tier2_prefix` → `explain_tier3_gram_hot` → `explain_tier3_gram_rare` → `explain_token_prefix` → `explain_sort_walk` → `explain_probe_by_film` → `selectivity_count_hot` → `class_counts` |
| Kit caps (`CAPS`) | `rowsReadPerStatement` 2,000,000; `rowsReadTotal` 10,000,000; `msPerStatement` 5,000; `msTotal` 120,000 |
| Schema stop | `schema.version < 60` → `search_index_schema_absent` (index tables from migration 0060). Do **not** assume a historical pin such as v69/v71/v73: re-read live `schema_contract.version` at execution; AIR-877 acceptance recorded schema **73**, and the repo chain currently ends at migration **0073** (= version 73). A live version ≥ 60 with both index tables present is the kit precondition; a version that no longer matches the execution commit's highest migration is a stop for a fresh GO, not improvisation |
| Read path | Cloudflare D1 read path only (`d1_database_query` / API connector `execute`): one SELECT / EXPLAIN per request. No Worker route, MCP tool, Workflow, lease, enqueue or outbound call. ADR 0107 GET baseline untouched |
| `node tests/film-search-measure.mjs` | `ok film-search-measure` (exit 0) — emit shape, digests, fixture plans/counts, `verify-step` / `verify` / `summarize`, stop rules and refusals |

Nothing above is a production measurement. Synthetic SQLite is not production evidence.

## Exact GO parameters proposed

| Parameter | Proposed exact value |
| --- | --- |
| Card / phase | AIR-899 R1 only (reader plans + candidate counts). Does **not** authorize R2, W1/W2 replay, backfill, maintenance, route/UI, flags, Tasks, Access, schema, shadow create/write/drop |
| Actor | Authorized Controller/operator named in the owner GO comment; sole executor for the run |
| Production target | D1 `iptv`, uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` (`wrangler.jsonc`). Describe/identity readback must equal this id+name **before** the first R statement; mismatch stops |
| Statements digest (GO text) | `fabc7735234291f8a787d910131988dbfc731f401b0bbadf9c1e8a7d57bccfad`. Any statement/SQL/rowCap change is a new digest and a new GO |
| Order | The eleven ids above, **exactly**, one request per statement, **no retries**. Holdpoint after every response before the next send |
| Caps (runaway guards; GO may lower) | Same kit `CAPS` unless the owner GO lowers them. Not product caps, latency gates or result limits |
| Per-response proof | Envelope must carry numeric `meta.rows_read`, `meta.duration`, `meta.rows_written`; `rows_written` present and exactly **0**. Missing/non-numeric meta or nonzero write → refusal → STOP before the next statement (`verify-step`) |
| Cumulative budget | Operator accumulates `rowsRead`/`ms` returned by each `verify-step` and stops **before** sending another statement when approved cumulative caps are reached. Whole-bundle `verify` re-checks totals but is not the mid-flight enforcement point |
| Holdpoint command | `node scripts/film-search-measure.mjs verify-step R <statement-id> <response.json>` → `CONTINUE` or `STOP` |
| Bundle close | Assemble `{"_statementsDigest":"<digest>","_capturedAt":"<UTC ISO>", "<id>": <envelope>, …}` then `verify` and `summarize`. Sanitized evidence only: counts, ranks, plan words. No title, alias, query term or film id leaves the database (terms are derived inside SQL) |
| Stop conditions | Kit stops: schema `< 60`; empty index; any Film without a sort row; any orphan term/sort row. Also stop on: identity mismatch; digest mismatch vs this envelope; invalid/forbidden payload shape; changed assumptions vs AIR-877 acceptance (for example empty index after claimed zero parity); cumulative or per-statement cap breach; any write observed. A stop is a finding, never edited away |
| Explicitly out | Shadow database; production writes; reader/route/UI activation; W1/W2; backfill/sync/TMDB/discovery; flags/Tasks/Access/schema; new queues; product caps from measured numbers; treating candidate-count agreement as ordered parity |

## What R1 answers (and what it does not)

R1 answers: do the dark reader's driver shapes use their indexes on live D1; what are per-class candidate
counts (exact, prefix, hottest/rarest gram including driver vs name-LIKE, token, browse, watchlist
browse); what do provider `rows_read` / duration say per statement; does the bounded hottest-gram count
stay ≤ 501. Candidate-count agreement is **not** ordered parity.

R1 does **not** walk cursors, prove exact ordered sequences, activate the reader, or change
`FILM_SEARCH_WORK_BOUND` (200) / `FILM_SEARCH_SET_MAX` (500). Those defaults stay provisional until
R1+R2 evidence justifies a separate reviewed change.

## Expected effort / cost (proposal, not a measurement)

Scale anchors (historical, for the owner GO only): W1 over ~15k Films cost ~251k rows_read / ~242 ms
provider duration for 10 statements; AIR-877 final population was ~15,182 Films with full term+sort
coverage. R1 adds EXPLAIN and multi-aggregate counts over that populated index. Expected operator work
is one short read-only pass (11 statements + holdpoints + verify/summarize), well inside the kit caps
unless a stop fires. If a single statement approaches the per-statement row or duration cap, stop and
return that finding — do not invent a new product gate or queue.

## What R1 changes for R2

| R1 finding | Effect on the separate R2 harness GO |
| --- | --- |
| Unindexed driver scan or unexpected temp B-tree on a driver line | Fix/review plan before R2; do not treat R2 ordered parity as meaningful on a broken driver |
| Hottest gram/token posting sizes vs provisional `W`/`setMax` | Informs whether defaults stay or need a reviewed change; still no new product cap from the measurement alone |
| Coverage/orphan/schema stop | Blocks R2 until the world matches the populated-index assumption |
| Plans and class counts clean | R2 may propose either a production read-only binding or an explicitly authorized shadow copy loaded from the post-backfill index — choice presented with R1 evidence, never assumed here |
| Domain sorts/filters | Remain typed `unavailable` unless the owning domain is ready; R2 does not approximate them |

R2 remains a **separate** scoped GO after R1 evidence: dark `searchFilms` / `filmSearchResponse` unchanged,
full cursor traversal to exhaustion (including empty continuations), driver vs probe/hydration accounting,
provider meta, exact deduplicated ordered parity against the brute-force oracle on one dataset.

## Rollback

This envelope and any later sanitized R1 evidence are documentation (and, if needed, kit-only code).
Code/docs rollback changes no D1/R2 data, markers, Access or schedules. An R1 run under a future GO is
read-only by construction (`rows_written=0` per statement); there is no data rollback for a completed R1.
