# Canonical Film search: actual-D1 workload measurement (S5b preparation, AIR-878)

Status: **prepared, not executed.** This runbook is the scoped measurement procedure of
[AIR-878](https://trello.com/c/4GJhyRxo) for [ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md)
decisions 3, 4, 8 and 10. The offline kit is `scripts/film-search-measure.mjs` (emit / verify / summarize,
the pattern of the [Film/Person E6 measurement](film-person-e6-budget-measurement.md)); its statements are
pinned by digest in `tests/film-search-measure.mjs`. Nothing here authorizes a production read, a write,
schema apply, backfill, maintenance-gate enablement, a flag, a Task or a route: each phase below needs its
own scoped owner GO, presented with that phase's digest and caps. No production read has been taken for
this preparation; offline SQLite evidence is never production evidence.

## What is measured, and in what order

The sequence is fixed by the activation obligations in
[film-search.md](../reference/domain/film-search.md#writer-batch-cost-and-the-activation-measurement-obligation-air-808-s32b)
and by AIR-877 (S4 backfill). There is no cyclic dependency: preparation proceeds without waiting for
AIR-877, and each measurement phase waits only for the data it measures.

| Phase | When | GO | Question answered |
| --- | --- | --- | --- |
| W1 | Before writer maintenance is enabled (schema 0060 applied; index may still be empty) | one scoped GO for the W bundle | Where do the heaviest real Films sit on the measured unit curve (aliases count/chars), how large is redirect fan-in, and what is the owner-edit envelope (held→verified/relinked Film set)? |
| W2 | Only if W1 placement is material (a Film at or beyond the fixture anchors) | separate L2/L3 decision, its own design | The complete batch of the heaviest real Films on the real provider path (elapsed, rows written, any provider refusal) |
| R1 | After AIR-877 populated the index to zero parity | one scoped GO for the R bundle | Do the reader's driver shapes use their indexes on D1, what are the per-class candidate counts (exact, prefix, hottest/rarest gram, token, browse, watchlist browse), and what do rows_read/duration say per statement? |
| R2 | After R1, under the same or a follow-up GO | scoped GO naming the harness | End-to-end traversal work of the dark reader against D1: pages to exhaustion (including empty continuations) per query class, exact parity against the oracle, latency. This needs the reader wired to a read-only D1 binding; the harness choice is presented with the R1 evidence, not decided here |

Phase W1 is pure reads over `film`, `film_alias`, `film_redirect`, `watchlist_film` and
`owner_review_entry`. Phase R1 reads the populated `film_search_term` / `film_search_sort` plus the same
catalog tables. No phase writes, leases, enqueues or calls an external service; no Worker route, MCP tool
or Workflow runs (ADR 0107 read-side-effect baseline is untouched: these are connector/API reads, not GET
routes). Results hold counts, ranks and plan words only: heaviest-Film statements return ranks, and every
query term in phase R is derived inside SQL (hottest/rarest posting), so no title, alias or identifier
leaves the database into the evidence bundle.

## Authorization and caps

Present the phase with `node scripts/film-search-measure.mjs emit-sql <W|R>`: the statements digest is the
GO text (any statement change is a new digest and a new GO). The kit's `CAPS` are runaway guards for the
measurement run (rows read and duration per statement and in total, from the response envelope `meta`);
the GO may lower them. They are not product caps, latency gates or result limits, and no measured number
below becomes a gate afterwards (owner decision A, AIR-878: a material real regression returns to the owner
with evidence before enabling; the 1 MB / 950-statement repository reference and any observed size are
measurements, not new limits, per the Workers Paid baseline).

## Procedure (each phase)

1. Emit: `node scripts/film-search-measure.mjs emit-sql W` (or `R`). Record the digest, the caps and the
   schema-version expectation with the GO request.
2. Run the statements **in the emitted order, one per request**, through the D1 read path named in each
   statement's classification, and stop at the first refusal or stop rule below. Keep each response
   envelope (`success`, `results`, `meta`) whole.
3. Assemble one results file `{"_statementsDigest": ..., "_capturedAt": "<UTC>", "<id>": <envelope>, ...}`
   and verify: `node scripts/film-search-measure.mjs verify <file>`. A refusal names the statement and the
   rule; a stop names the precondition that failed. Do not repair a bundle by editing rows.
4. Summarize: `node scripts/film-search-measure.mjs summarize <file>`. Record the summary, the digest,
   the statement count and the totals (rows read, duration) in the dated evidence file for the run.
   Published evidence holds counts, ranks and plan words only.

Stop rules enforced by `verify`: schema below 60 (`search_index_schema_absent`); phase R additionally:
empty index, a Film without a sort row (`sort_coverage_incomplete`), any orphan term/sort row. A stop is
a finding about the world the measurement assumed, reported as-is; it is never edited away.

Reading phase R plans: the verdict line per driver is its `SEARCH … USING INDEX/PRIMARY KEY` row. The
derived-term subqueries (`HOT_*` in the kit) contribute their own `SCALAR SUBQUERY` lines and a temporary
B-tree for their `ORDER BY COUNT(*)`; that is the measurement's own term derivation, not the reader's
plan. `summarize` flags any `SCAN film_search_term` without an index and any temporary sort, and reports
them per statement so the distinction stays visible.

## Decisions this evidence feeds (no new gate)

- **W default (raw candidate budget).** `FILM_SEARCH_WORK_BOUND` (200) and `FILM_SEARCH_SET_MAX` (500) in
  `src/film-search-reader.js` stay provisional until R1/R2. The measured justification is recorded with
  the evidence: per query class, the driver rows a page visits (R2), empty-continuation pages to
  exhaustion, and the R1 posting sizes (hottest gram/token) as the candidate bound. Changing a default is
  a reviewed code change with the measurement cited; no cap, queue or materialization is introduced by
  the measurement itself, and `W` never bounds probes or hydration (ADR 0243 decision 4 counts them
  separately).
- **Writer maintenance enablement.** W1 places the heaviest real Films on the AIR-808 S3.2b curve
  (the kit interpolates the two measured fixture slopes and labels them as offline estimates). If the
  heaviest real unit sits materially beyond the anchors, W2 is designed and taken to the owner before
  enabling; a Film that does not fit one provider batch is a material owner decision, never a silent cap
  (film-search.md activation obligation).
- **Owner-edit envelope (owner decision A residual).** W1 reports the held-link set resolvable through
  `film_redirect` (depth 8) to distinct terminal Films — the at-most affected Film set of one ordinary
  whole-set owner edit — plus the heaviest single link. If that envelope is material against the AIR-808
  S3.6 measured owner-commit budget, it returns to the owner with the evidence and alternatives before
  enabling; otherwise it is recorded as measured residual workload, with no speculative optimization.
- **Domain sorts/filters** are measured only when their owning domain is ready; until then they stay
  typed `unavailable` (ADR 0243 decision 4) and this procedure does not approximate them.

## Rollback

The kit and this runbook are code and documentation only; a measurement run reads and writes nothing, so
there is no data rollback. Reverting the kit changes no runtime path (it is not bundled). Any later
change to `W`/`setMax` defaults or gate enablement is its own reviewed change under its own GO; code
rollback never reverts D1/R2 data, markers, Access or schedules.
