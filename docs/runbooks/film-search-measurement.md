# Canonical Film search: actual-D1 workload measurement (S5b preparation, AIR-878)

Status: **prepared, not executed.** This runbook is the scoped measurement procedure of
[AIR-878](https://trello.com/c/4GJhyRxo) for [ADR 0243](../adr/0243-canonical-film-search-and-read-contract.md)
decisions 3, 4, 8 and 10. The offline kit is `scripts/film-search-measure.mjs` (emit / verify-step /
verify / summarize, the pattern of the [Film/Person E6 measurement](film-person-e6-budget-measurement.md));
its statements are pinned by digest in `tests/film-search-measure.mjs`. Nothing here authorizes a
production read, a write, schema apply, backfill, maintenance-gate enablement, a flag, a Task or a route:
each phase below needs its own scoped owner GO, presented with that phase's digest and caps. No production
read has been taken for this preparation; offline SQLite evidence is never production evidence.

## What is measured, and in what order

The sequence is fixed by the activation obligations in
[film-search.md](../reference/domain/film-search.md#writer-batch-cost-and-the-activation-measurement-obligation-air-808-s32b)
and by AIR-877 (S4 backfill). There is no cyclic dependency: preparation proceeds without waiting for
AIR-877, and each measurement phase waits only for the data it measures. Writer readiness is a proof with
two mandatory parts — the W1 census **and** the W2 provider-path batch measurement — not a census alone:
the activation obligation requires the complete batch of the heaviest real Films, and the ordinary owner
edit envelope, measured on the real provider path before maintenance is enabled. W2 is part of that
existing readiness proof, not a new gate and not an optional follow-up, and it is not executed by this
preparation.

| Phase | When | GO | Question answered |
| --- | --- | --- | --- |
| W1 | Before writer maintenance is enabled (schema 0060 applied; index may still be empty) | one scoped GO for the W bundle | Where do the heaviest real Films sit on the measured unit curve (aliases count/chars, redirect fan-in), and what is the exact owner reclassification drift set of the current document — stored versus recomputed links, both affected sides resolved film-first to survivors (below)? |
| W2 | After W1, before maintenance enablement; **mandatory** | its own scoped GO (shadow-database write experiment, below) | The complete atomic batches of the heaviest real units and of an ordinary owner commit, on the real provider path: statements, binds, SQL and bound bytes, elapsed, rows_written, any refusal |
| R1 | After AIR-877 populated the index to zero parity | one scoped GO for the R bundle | Do the reader's driver shapes use their indexes on D1, what are the per-class candidate counts (exact, prefix, hottest/rarest gram, token, browse, watchlist browse), and what do rows_read/duration say per statement? Candidate-count agreement is not ordered parity |
| R2 | After R1, under the same or a follow-up GO | scoped GO naming the harness | End-to-end traversal work of the dark reader itself against D1: pages to exhaustion (including empty continuations) per query class, exact ordered parity against the oracle, latency (outline below) |

Phase W1 is pure reads over `film`, `film_alias`, `film_redirect`, `watchlist_film`, `film_external_id`
and `owner_review_entry`. Phase R1 reads the populated `film_search_term` / `film_search_sort` plus the
same catalog tables. No phase W1/R1 statement writes, leases, enqueues or calls an external service; no
Worker route, MCP tool or Workflow runs (ADR 0107 read-side-effect baseline is untouched: these are
connector/API reads, not GET routes). Results hold counts, ranks and plan words only: heaviest-Film
statements return ranks, and every query term in phase R is derived inside SQL (hottest/rarest posting),
so no title, alias or identifier leaves the database into the evidence bundle.

### The W1 owner set: stored versus recomputed (not stored held rows)

W1 does **not** histogram the stored `identity_state='held'` rows: a stored held row with a null link
can become verified at the next ordinary commit, and a stored verified row can revoke or relink, so the
stored state alone measures the wrong set. Instead the kit reproduces the live classification contract
in SQL, with no new resolver: `classify` in `src/owner-review-d1.js` resolves a Film `source_key` to one
identity link from the union of the Film row `'film:'||key`, the `film_redirect` target of
`'film:'||key`, and the trusted non-conflicting external id (scheme `tmdb` with the digits of a
`tmdb_<n>` key; scheme `letterboxd` with the key itself when it does not start with `tmdb_`);
`tmdb_tv` keys are never looked up; zero or several distinct resolutions stay held. That union is the
same `RESOLVED` set the commit-time `classificationProofs` fence re-derives in `src/film-search-index-unit.js`.
Recomputing it for every stored Film key and comparing per link against the stored verified
`(source_key, payload)` sets — the `changedLinks` comparison, with payloads held equal because the
current document is being reclassified, not edited — gives both affected sides exactly: held-to-verified,
verified-to-held, relinked, unchanged, plus the tv / ambiguous / unresolved held buckets that partition
the keys. Changed links resolve to survivors film-first (a link that is a Film row is its own survivor,
even when it is also a redirect source; otherwise the redirect chain end — `survivorsOf`, with a path
guard against cycles in SQL and an explicit depth guard of 80 that catalog chains do not approach).
Unresolved and cycle links are counted separately and never folded into the survivor count. This drift
set is exact for a recommit of the current document; a future edit's payload changes are that edit's own
content and are measured by actually replaying the owner commit in W2, never inferred here.

## Authorization and caps

Present the phase with `node scripts/film-search-measure.mjs emit-sql <W|R>`: the statements digest is the
GO text (any statement change is a new digest and a new GO). The kit's `CAPS` are runaway guards for the
measurement run (rows read and duration per statement and in total, from the response envelope `meta`);
the GO may lower them. They are not product caps, latency gates or result limits, and no measured number
below becomes a gate afterwards (owner decision A, AIR-878: a material real regression returns to the owner
with evidence before enabling; the 1 MB / 950-statement repository reference and any observed size are
measurements, not new limits, per the Workers Paid baseline).

## Procedure (phases W1/R1)

1. Emit: `node scripts/film-search-measure.mjs emit-sql W` (or `R`). Record the digest, the caps and the
   schema-version expectation with the GO request.
2. Run the statements **in the emitted order, one per request**, through the D1 read path named in each
   statement's classification. **Holdpoint after every statement:** judge that one response before sending
   the next —
   `node scripts/film-search-measure.mjs verify-step <W|R> <statement-id> <response.json>` —
   and stop on `STOP`. The per-statement check covers the envelope shape, `meta.rows_written` present and
   exactly 0 (the `inspect` convention of `scripts/d1-backfill.mjs`: a missing or nonzero value is not
   evidence of a read-only execution), the per-statement caps, and that statement's own stop rule. This
   holdpoint is the only point where a cap can stop the run mid-flight; verifying a completed bundle
   afterwards proves nothing about what was sent, so the bundle judgement never substitutes for it.
3. Assemble one results file `{"_statementsDigest": ..., "_capturedAt": "<UTC>", "<id>": <envelope>, ...}`
   and verify the whole bundle: `node scripts/film-search-measure.mjs verify <file>` (digest pin, every
   statement re-checked including `rows_written`, cumulative run totals, all stop rules). A refusal names
   the statement and the rule; a stop names the precondition that failed. Do not repair a bundle by
   editing rows.
4. Summarize: `node scripts/film-search-measure.mjs summarize <file>`. Record the summary, the digest,
   the statement count and the totals (rows read, duration) in the dated evidence file for the run.
   Published evidence holds counts, ranks and plan words only.

Stop rules enforced by `verify`/`verify-step`: schema below 60 (`search_index_schema_absent`); phase R
additionally: empty index, a Film without a sort row (`sort_coverage_incomplete`), any orphan term/sort
row. A stop is a finding about the world the measurement assumed, reported as-is; it is never edited away.

Reading phase R plans: the verdict line per driver is its first row (`driverDetail`: `SEARCH … USING
INDEX/PRIMARY KEY`, or the sort walk's covering index). Everything after it belongs to the SQL-side
derivation of the term (scalar subquery over the posting counts); its rows, its temporary B-tree and its
share of `rows_read`/duration are the measurement's own cost, reported as `derivationDetails`, never as
reader driver, probe or hydration cost. `summarize` flags an unindexed driver scan and a driver temporary
sort separately from the derivation's. Equal driver and name-LIKE counts for the hottest gram are
candidate-count agreement for one term, not ordered parity; ordered parity is R2.

## Phase W2: the mandatory provider-path batch measurement (procedure, not executed here)

W1 ranks and counts; it does not measure a batch. W2 measures the complete atomic batches of the
heaviest real units and of an ordinary owner commit on the real provider path, before maintenance is
enabled. Its GO is separate because it writes — to a throwaway target only:

1. **Selection (identifiers stay local).** From the verified W1 bundle, the operator re-runs the heaviest
   statements locally with `film_id` added *in the operator's own session only* (identifiers never enter
   the evidence bundle or any published file) and selects: the heaviest Film unit by alias characters,
   the heaviest by alias count, the largest redirect fan-in survivor, the heaviest affected survivor
   from `owner_affected_heaviest`, and one median Film as the ordinary control. The selection is recorded
   in evidence as ranks and counts, exactly as W1 reports them.
2. **Offline planner pass (labelled offline, never substituted for the provider result).** The selected
   rows are exported (step 3's export) into the existing sqlite stand-in harness
   (`tests/film-search-index-unit-budget.mjs` shape) and the complete batches are captured there with
   `measureStatements`: statement count, binds, SQL bytes, bound bytes. These numbers sit in their own
   column of the W2 evidence, named offline.
3. **Target and export.** Under the W2 GO, create a throwaway shadow D1 database in the same account
   (name recorded in the GO, e.g. `iptv-s5b-shadow`), apply the migration chain to the then-current
   schema version with the existing migration operator, and load only the selected subset plus its
   closure (Film rows, aliases, redirects, external ids, owner entries, localization sources and
   dimension rows, authority markers) exported from production by the same read-only statements whose
   responses must prove `rows_written = 0` (step 2's holdpoint applies to the export reads too).
   Production is never written; its only role is the export reads.
4. **Provider experiment.** Drive the existing writer entry points — `mutateFilm`, `writeFilmFacts`,
   `recordLocalizationSources`, `writeFilmLocalizationProjection`, `mergeFilms` and the owner
   whole-set `commit` — against the shadow database through the account's D1 REST query path (the
   `createD1Adapter` pattern of `scripts/d1-backfill.mjs`, pointed at the shadow `databaseId`; the thin
   prepare/bind/batch wiring over that adapter is presented with the W2 GO package before execution, it
   is not invented here), with the search-index maintenance gate open in its offline test mode. For the
   owner workload, replay an ordinary whole-set commit of the current document (exported slices,
   payloads unchanged) on the shadow and check the affected survivor set against the W1 prediction —
   disagreement is a finding, reported as such. Capture per batch: statement count, maximum binds, SQL
   bytes, bound bytes, maximum row/string bytes, elapsed wall time of the provider round trips,
   `rows_written` from every response meta, and the outcome (applied, refused with its code, or
   replayed). A provider refusal is a result, recorded verbatim.
5. **Boundary and recovery.** Every write lands in the shadow database only; production rows_written
   stays provably 0 across the export. After readback, drop the shadow database (recorded in the GO;
   dropping it touches no production data, marker, flag or schedule). Code rollback after W2 changes no
   data anywhere. If a material provider regression appears — a heaviest real batch that does not fit,
   or the owner commit batch materially beyond the AIR-808 S3.6 offline measurement — the evidence goes
   to the owner with alternatives before maintenance is enabled. No speculative optimization and no hard
   cap is introduced by the measurement.

## Phase R2 outline: end-to-end traversal against D1 (harness decided with the R1 evidence)

R1 proves plans and candidate counts; it does not prove traversal. R2 reuses the delivered dark reader
unchanged — `searchFilms`/`filmSearchResponse` in `src/film-search-reader.js` with its real injected
collaborators (`ReadModel.displayTitles`, the authority and identity reads) — bound to a read-only D1
database handle for the populated catalog (the same shadow database loaded from the post-backfill index,
or a production read binding if the R2 GO names one; the choice is presented with the R1 evidence, and
no route is activated either way). Per representative query class (exact name, prefix, selective and
dense substring, short tokens, browse, alphabetical with text, selective filter): walk cursors to
exhaustion and record pages, empty intermediate pages, the reader `work` object per page (statements by
bucket, driver rows vs probe/hydration rows separately, plan, latency) and the provider `meta` per
statement; compare the concatenated sequence, in order and deduplicated, against the brute-force oracle
over the same name sets (the `tests/film-search-reader.mjs` oracle pattern, run over the exported or
shadow catalog). Equality of candidate counts in R1 is never presented as this proof. R2 needs no second
reader and no new runtime surface; it is a harness GO, presented after R1.

## Decisions this evidence feeds (no new gate)

- **W default (raw candidate budget).** `FILM_SEARCH_WORK_BOUND` (200) and `FILM_SEARCH_SET_MAX` (500) in
  `src/film-search-reader.js` stay provisional until R1/R2. The measured justification is recorded with
  the evidence: per query class, the driver rows a page visits (R2), empty-continuation pages to
  exhaustion, and the R1 posting sizes (hottest gram/token) as the candidate bound. Changing a default is
  a reviewed code change with the measurement cited; no cap, queue or materialization is introduced by
  the measurement itself, and `W` never bounds probes or hydration (ADR 0243 decision 4 counts them
  separately).
- **Writer maintenance enablement.** W1 places the heaviest real Films on the AIR-808 S3.2b curve
  (the kit interpolates the two measured fixture slopes and labels them as offline estimates), and W2
  then measures those exact heaviest units and the ordinary owner commit on the provider path, as the
  activation obligation requires. A Film that does not fit one provider batch is a material owner
  decision, never a silent cap (film-search.md activation obligation).
- **Owner-edit envelope (owner decision A residual).** W1 reports the exact stored-versus-recomputed
  drift set of the current document (both sides, film-first survivors, unresolved/cycle separate) and
  W2 replays the complete owner commit carrying that workload on the provider path. If the measured
  batch is material against the AIR-808 S3.6 offline measurement, it returns to the owner with the
  evidence and alternatives before enabling; otherwise it is recorded as measured residual workload,
  with no speculative optimization.
- **Domain sorts/filters** are measured only when their owning domain is ready; until then they stay
  typed `unavailable` (ADR 0243 decision 4) and this procedure does not approximate them.

## Rollback

The kit and this runbook are code and documentation only; a W1/R1 measurement run reads and writes
nothing, so there is no data rollback. Reverting the kit changes no runtime path (it is not bundled).
W2 writes only its throwaway shadow database, dropped after readback. Any later change to `W`/`setMax`
defaults or gate enablement is its own reviewed change under its own GO; code rollback never reverts
D1/R2 data, markers, Access or schedules.
