# AIR-899 S5b-R R1: production read-only GO envelope (prepared, awaiting scoped owner GO)

Date: 2026-12-12 (offline preparation only — no production statement was executed or is authorized by
this document). Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Procedure: phase R1 of the
[film-search measurement runbook](../../runbooks/film-search-measurement.md). Kit pin:
`scripts/film-search-measure.mjs` / `tests/film-search-measure.mjs` on `main` SHA
`c12a2e241bb208c0f7296a578f92277ed6a8488a` (AIR-877 sanitized backfill evidence merge). Prerequisites
COMPLETE: [AIR-877](https://trello.com/c/2VbBwzmE) Done (production index backfill and aggregate zero
parity), [AIR-809](https://trello.com/c/s6zWcXfD) dark reader delivered. Writer phases W1/W2 stay on
[AIR-878](https://trello.com/c/4GJhyRxo) and are **not** repeated here. This file prepares **R1 only**;
the R2 harness is **not** prepared here and needs its own later envelope after R1 evidence.

## Offline preparation readback (this PR)

| Check | Result |
| --- | --- |
| `node scripts/film-search-measure.mjs emit-sql R` | phase `R`, `readOnly: true`, `notAGo: true`, **11** steps |
| Statements digest | `fabc7735234291f8a787d910131988dbfc731f401b0bbadf9c1e8a7d57bccfad` (matches `tests/film-search-measure.mjs` pin; unchanged by this preparation) |
| Statement order | `schema` → `index_coverage` → `explain_tier1_exact` → `explain_tier2_prefix` → `explain_tier3_gram_hot` → `explain_tier3_gram_rare` → `explain_token_prefix` → `explain_sort_walk` → `explain_probe_by_film` → `selectivity_count_hot` → `class_counts` |
| Kit caps (`CAPS`) | `rowsReadPerStatement` 2,000,000; `rowsReadTotal` 10,000,000; `msPerStatement` 5,000; `msTotal` 120,000 |
| Schema expectation | Production registry: migration **0073** applied, expected `schema_contract.version` **73** ([migrations/README.md](../../../migrations/README.md), [AIR-877 acceptance](air-877-s4-production-backfill-2026-12-12.md) pins). Kit hard stop remains `version < 60` → `search_index_schema_absent` (search index tables from 0060). The first R statement re-reads live version; unexpected version (≠ 73 at GO time) or a relevant search-index contract change stops for Controller disposition. An unrelated migration present in the execution commit but not yet applied is **not** by itself a new-GO condition |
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
| Cumulative budget | Operator accumulates `rowsRead`/`ms` returned by each `verify-step` and stops **before** sending another statement when approved cumulative caps are reached (`rowsReadTotal` / `msTotal`, or any lowered GO values). Whole-bundle `verify` re-checks totals but is not the mid-flight enforcement point |
| Holdpoint command | `node scripts/film-search-measure.mjs verify-step R <statement-id> <response.json>` → `CONTINUE` or `STOP` |
| Bundle close | Assemble `{"_statementsDigest":"<digest>","_capturedAt":"<UTC ISO>", "<id>": <envelope>, …}` then `verify` and `summarize`. Sanitized evidence only: counts, ranks, plan words. No title, alias, query term or film id leaves the database (terms are derived inside SQL) |
| Stop conditions | Exact kit/holdpoint stops only: schema `< 60`; empty index; any Film without a sort row; any orphan term/sort row; identity mismatch; digest mismatch vs this envelope; invalid/forbidden payload shape; missing/non-numeric meta; `rows_written ≠ 0`; per-statement or cumulative **cap breach** (the approved numeric caps, not an informal near-cap threshold); unexpected live schema version vs the expected production pin above (Controller disposition); relevant search-index contract change. A stop is a finding, never edited away. Near-cap observations may be recorded in evidence without inventing a new stop threshold |
| Explicitly out | Shadow database; production writes; reader/route/UI activation; W1/W2; backfill/sync/TMDB/discovery; flags/Tasks/Access/schema; new queues; product caps from measured numbers; treating candidate-count agreement as ordered parity; a blanket plan/latency gate that blocks R2 without material-regression disposition |

## What R1 answers (and what it does not)

R1 answers: do the dark reader's driver shapes use their indexes on live D1; what are per-class candidate
counts (exact, prefix, hottest/rarest gram including driver vs name-LIKE, token, browse, watchlist
browse); what do provider `rows_read` / duration say per statement; does the bounded hottest-gram count
stay ≤ 501. Candidate-count agreement is **not** ordered parity.

R1 does **not** walk cursors, prove exact ordered sequences, activate the reader, prepare the R2
harness, or change `FILM_SEARCH_WORK_BOUND` (200) / `FILM_SEARCH_SET_MAX` (500). Those defaults stay
provisional until R1+R2 evidence justifies a separate reviewed change.

## Expected effort / cost (context only, not a prediction)

Historical context for the owner GO, not a cost forecast for populated-index R1: the AIR-878 W1
census (pre-index population) over the then-catalog cost ~251k rows_read / ~242 ms provider duration
for 10 writer-readiness statements. AIR-877 recorded a **pre-apply baseline** of 15,182 Films examined
and notes population drift during the run; accepted evidence does **not** reconstruct a measured final
Film population for use as an R1 scale pin. R1's EXPLAIN and multi-aggregate counts run over the live
populated gram/token/name/sort index and can differ materially from that W1 shape. Operator work remains
one read-only pass (11 statements + holdpoints + verify/summarize). Enforcement uses only the precise
cap/holdpoint rules above; do not invent a product gate or queue from measured numbers.

## What R1 feeds into R2 (findings, not automatic gates)

R1 reports plan words and provider work so a later R2 harness GO can be written proportionately.
Correctness (index coverage, orphans, schema, ordered-parity readiness of the *data*) stays separate
from performance (driver plan shape, rows_read, duration, temporary B-trees). An unindexed driver line
or unexpected driver temp B-tree is a **finding**: record driver vs derivation details and measured
work; decide a proportionate fix only if evidence shows a material regression warranting owner
disposition (ADR 0243 / standing measurement procedure). It is **not** an unconditional authorization
or optimization gate, and it does not by itself prove that ordered parity cannot be evaluated.

| R1 finding | How it informs the separate R2 harness GO |
| --- | --- |
| Plan words (indexed / scan / temp B-tree) and driver vs derivation split | Reported as measured evidence; proportionate follow-up only if material |
| Hottest gram/token posting sizes vs provisional `W`/`setMax` | Informs whether defaults stay or need a reviewed change; still no new product cap from the measurement alone |
| Coverage/orphan/schema stop (kit rules) | The populated-index assumption failed; fix the world or re-GO before R2 |
| Plans and class counts obtained without stop | R2 may then propose either a production read-only binding or an explicitly authorized shadow copy — choice presented with R1 evidence, never assumed here |
| Domain sorts/filters | Remain typed `unavailable` unless the owning domain is ready; R2 does not approximate them |

R2 remains a **separate**, not-yet-prepared scoped GO after R1 evidence: dark `searchFilms` /
`filmSearchResponse` unchanged, full cursor traversal to exhaustion (including empty continuations),
driver vs probe/hydration accounting, provider meta, exact deduplicated ordered parity against the
brute-force oracle on one dataset.

## Rollback

This envelope and any later sanitized R1 evidence are documentation (and, if needed, kit-only code).
Code/docs rollback changes no D1/R2 data, markers, Access or schedules. An R1 run under a future GO is
read-only by construction (`rows_written=0` per statement); there is no data rollback for a completed R1.
