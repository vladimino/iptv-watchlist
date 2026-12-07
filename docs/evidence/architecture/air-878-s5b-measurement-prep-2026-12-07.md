# AIR-878 S5b: actual-D1 measurement preparation (offline evidence, no production read)

7 December 2026, offline. The measurement kit `scripts/film-search-measure.mjs` and its procedure
([film-search measurement runbook](../../runbooks/film-search-measurement.md)) on the sqlite3-CLI D1
stand-in over the real migration chain through v60, seeded fixtures only. No production read or write, no
Worker, R2 or Cloudflare access, no schema apply, backfill, flag, Task, Access change or gate enablement.
This preparation executes no measurement on D1 and is not a GO for one: phase W (writer readiness) and
phase R (reader workload) each need their own scoped owner GO, and phase R additionally waits for AIR-877
to populate the index, exactly as its runbook states.

## What was delivered

An offline emit / verify / summarize kit in the established measurement pattern (cf. AIR-374 E6), with
two pinned statement sets (digest = SHA-256 over id, SQL and row cap per statement):

| Phase | Statements | Digest | Answers |
| --- | --- | --- | --- |
| W — writer readiness, before maintenance enablement | 12 | `27d821bb50c29e6f983279d3bfd5bd32d4b8b4e8e43d347bb11c879705bd4730` | schema pin; catalog and owner-domain counts; alias histogram and the 20 heaviest Films by count and by characters (ranks only); redirect fan-in histogram and heaviest survivors; verified/held owner rows per link; held rows by link and unlinked; the held-link set resolved through `film_redirect` (depth 8) to distinct terminal Films — the owner-edit envelope of owner decision A |
| R — reader workload, after AIR-877 parity | 11 | `fabc7735234291f8a787d910131988dbfc731f401b0bbadf9c1e8a7d57bccfad` | schema pin; index coverage against the catalog (sort coverage, per-kind rows, orphans); EXPLAIN QUERY PLAN for every reader driver shape (tier 1 exact, tier 2 prefix, tier 3 hottest and rarest gram, short-token, alphabetical walk, by-film probe) with terms derived inside SQL; the bounded selectivity count at the hottest gram; per-class candidate counts (exact, prefix, gram driver vs name-LIKE oracle, token, browse, watchlist browse) |

Every statement is one read-only SELECT (the recursive held-link walk is one `WITH RECURSIVE … SELECT`;
the EXPLAIN statements are validated to the same substance in the kit because the shared
`assertReadOnly` pins a SELECT-first shape). Caps in `CAPS` are runaway guards for the measurement run
(rows read / duration from the response envelope); they are not product limits or latency gates, and no
measured number becomes a gate afterwards: `FILM_SEARCH_WORK_BOUND` / `FILM_SEARCH_SET_MAX` stay
provisional defaults until the measured evidence justifies a reviewed change. Results hold counts, ranks
and plan words only — no title, alias, query term or film identifier leaves the database.

`verify` enforces the digest pin, per-statement shape and caps, payload-pattern absence, and the stop
rules (schema below 60; phase R: empty index, incomplete sort coverage, orphan rows). `summarize`
computes the weighted histogram percentiles, places the heaviest real Films on the AIR-808 S3.2b measured
curve by interpolating its two fixture slopes (labelled offline estimates, not D1 claims), reports the
owner-held envelope, and for phase R flags any unindexed term scan or temporary sort per plan, naming the
derived-term subquery contribution separately from the driver verdict line.

## What the offline run proved

`tests/film-search-measure.mjs` (core suite) on the real chain to v60 with seeded Films, aliases, a
two-hop redirect chain, held/verified owner rows, and a populated index fixture:

- both phases emit read-only shapes with hard row caps and stable pinned digests; the kit is textually
  free of live surfaces (`fetch(`, `.prepare(`, `database(`, wrangler) and is named by neither
  `build.mjs` nor the Worker entry;
- every phase-W statement answers on the fixture and the summary places the seed correctly (heaviest
  Film 3 aliases / 65 chars, placement 17 statements by the labelled slope interpolation; held links
  resolve 3 links → 2 terminal Films, 1 direct-present link set, 1 unresolved), with no identifier in
  any output row;
- every phase-R statement answers on the populated fixture: coverage exact (zero Films without a sort
  row, zero orphans), class counts as seeded (hottest gram 3 Films by driver and by name-LIKE oracle,
  browse 5 named + 1 unnamed, watchlist browse 3), and no plan scans `film_search_term` without an index
  — the sort walk uses `film_search_sort_order`, the probe uses `film_search_term_by_film`;
- every refusal fires: digest mismatch, missing result, plain rows without envelope meta, rows-read cap,
  column mismatch, payload-pattern value, unknown result key; stop rules fire for schema 59, incomplete
  sort coverage and orphan rows;
- the CLI (`emit-sql`, `verify`, `summarize`) exits 0/1/2 as contracted and never writes its input file.

Local fixture numbers above are stand-in evidence for the kit's arithmetic only. They are not D1
measurements, not production counts and not provider limits, and nothing here claims D1 latency,
rows-written or batch behaviour.

## What remains (separately authorized)

Per the runbook sequence: the phase-W GO and read (writer evidence before maintenance enablement), the
conditional phase-W2 provider-path batch design only if W1 placement is material, and phases R1/R2 after
AIR-877's populated parity — R2 (dark-reader traversal against a read-only D1 binding, pages to
exhaustion including empty continuations, exact oracle parity and latency) needs its harness presented
with the R1 evidence under its own scoped GO. Until then `W` and `setMax` remain the reader's provisional
engineering defaults (200 / 500), the maintenance gate stays closed, and no route is activated by this
slice. AIR-878 stays open for those authorized measurements; this delivery is the preparation its latest
handoff scoped.
