# Canonical Film search: actual-D1 workload measurement (S5b)

Status: **writer phases Done; R1 executed; R2 attempt 7 executed** ([evidence](../evidence/architecture/air-899-s5b-r2-attempt7-2026-12-14.md)): eight classes exhausted with ordered parity on one throwaway shadow. Per-class reader-work counters from that run were not retained. The harness is not authorized to run again by this page. The 14 December 2026 amendment of ADR 0243 keeps functional R1/R2 readiness on AIR-899 and moves the missing per-class D1 work and latency measurement to [AIR-934](https://trello.com/c/NESBAkyX), where it stays mandatory before Main and Admin. That measurement is operation B of the [read-contract rollout](film-search-read-activation.md). That move is not a waiver and not an activation. This runbook is the
scoped measurement procedure for [ADR 0243](../adr/0243-canonical-film-search-and-read-contract.md)
decisions 3, 4, 8 and 10. Owner split 09.12.2026: writer readiness W1/W2 is
[AIR-878](https://trello.com/c/4GJhyRxo) (Done); reader readiness R1/R2 is
[AIR-899](https://trello.com/c/dBmAI1Jw) after Done [AIR-877](https://trello.com/c/2VbBwzmE). The offline kit is
`scripts/film-search-measure.mjs` (emit / verify-step / verify / summarize, the pattern of the
[Film/Person E6 measurement](film-person-e6-budget-measurement.md)); its statements are pinned by digest
in `tests/film-search-measure.mjs`. R2 reuses the dark reader via
`scripts/film-search-r2-harness.mjs` ([R2 GO envelope](../evidence/architecture/air-899-s5b-r2-go-envelope-2026-12-12.md)).
Nothing here authorizes a production read, a write, schema apply, backfill, maintenance enablement, a
flag, a Task or a route: each phase below needs its own scoped owner GO, presented with that phase's
digest and caps. Offline SQLite evidence is never production evidence. Historical W1/W2/R1 capture files
are frozen; this page only tracks current phase ownership and procedure.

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
| W1 | Before writer maintenance is enabled (schema 0060 applied; index may still be empty); card [AIR-878](https://trello.com/c/4GJhyRxo) **Done** | one scoped GO for the W bundle | Where do the heaviest real Films sit on the measured unit curve (aliases count/chars, redirect fan-in), and what is the exact owner reclassification drift set of the current document — stored versus recomputed links, both affected sides resolved film-first to survivors (below)? |
| W2 | After W1, before maintenance enablement; **mandatory**; AIR-878 **Done** | its own scoped GO (shadow-database write experiment, below) | The complete atomic batches of the heaviest real units and of an ordinary owner commit, on the real provider path: statements, binds, SQL and bound bytes, elapsed, rows_written, any refusal |
| R1 | After Done AIR-877; card [AIR-899](https://trello.com/c/dBmAI1Jw); [R1 GO envelope](../evidence/architecture/air-899-s5b-r1-go-envelope-2026-12-12.md); **executed** [R1 evidence](../evidence/architecture/air-899-s5b-r1-measurement-2026-12-12.md) | one scoped GO for the R bundle | Do the reader's driver shapes use their indexes on D1, what are the per-class candidate counts (exact, prefix, hottest/rarest gram, token, browse, watchlist browse), and what do rows_read/duration say per statement? Candidate-count agreement is not ordered parity |
| R2 | After R1; card AIR-899; [R2 GO envelope](../evidence/architecture/air-899-s5b-r2-go-envelope-2026-12-12.md); **attempt 7 executed** [evidence](../evidence/architecture/air-899-s5b-r2-attempt7-2026-12-14.md) | scoped GO naming the harness | End-to-end traversal work of the dark reader itself against D1: pages to exhaustion (including empty continuations) per query class, exact ordered parity against the oracle, latency (outline below). Attempt 7 proved ordered parity and page counts. Its per-class work counters were not retained |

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
Unresolved and cycle links are counted separately and never folded into the survivor count; a link the
depth guard stops before any terminal, cycle or unresolved end is counted `depth_limited_links` and
makes the affected set **incomplete rather than exact** (reported as such in the summary). Zero affected
survivors is a valid measured outcome — `owner_affected_heaviest` then returns zero rows by design, and
`verify` cross-checks that emptiness against the survivor count in both directions. This drift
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
   evidence of a read-only execution), the per-statement caps, and that statement's own stop rule.
   Accumulate the `rowsRead`/`ms` counters every `verify-step` returns across the run and stop
   **before sending another statement** when the approved cumulative caps are reached; the
   retrospective whole-bundle verification re-checks those totals but is not the enforcement point.
   This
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
enabled. Its GO is separate because it writes — to a throwaway target only. The exact proposed GO
parameters (export scope, shadow lifecycle/schema pin/identity, adapter wiring, batches, readback,
cleanup, stop conditions) are frozen in the
[W2 GO envelope](../../evidence/architecture/air-878-s5b-w2-go-envelope-2026-12-08.md); this section is
the standing procedure it parameterizes:

1. **Selection — two experiments, not one subset.** (a) *Unit experiment* (a subset is correct here):
   from the verified W1 bundle the operator re-runs the heaviest statements locally with `film_id`
   added *in the operator's own session only* (identifiers never enter the evidence bundle or any
   published file) and selects the heaviest Film unit by alias characters, the heaviest by alias count,
   the largest redirect fan-in survivor, the heaviest affected survivor from `owner_affected_heaviest`
   — or none when W1 reports zero affected survivors, a valid no-drift outcome — and one median Film as
   the ordinary control. (b) *Owner experiment* (no selection): the workload is the **full current
   owner document** — every Film and Person entry with its stored payload — because the real commit
   reclassifies every entry and writes the whole set atomically; a shadow loaded with a few selected
   Films cannot reproduce that classification or batch. The unit selection is recorded in evidence as
   ranks and counts, exactly as W1 reports them.
2. **Offline planner pass (labelled offline, never substituted for the provider result).** The selected
   unit rows are exported (step 3) into the existing sqlite stand-in harness
   (`tests/film-search-index-unit-budget.mjs` shape) and the complete batches are captured there with
   `measureStatements`: statement count, binds, SQL bytes, bound bytes. The full owner document is
   likewise captured offline on a stand-in copy with the existing owner-writer harness shape
   (`tests/film-search-index-owner-writer.mjs`). These numbers sit in their own column of the W2
   evidence, named offline.
3. **Target, shadow setup and loads.** Under the W2 GO, create a throwaway shadow D1 database in the
   same account (name recorded in the GO, e.g. `iptv-s5b-shadow`) and record the `database_id` and name
   returned at creation. **Do not use `scripts/d1-migration-window-production.mjs` for the shadow:** it
   is pinned to the production database UUID and name and refuses any other target — do not relax it.
   Instead, verify the target identity first (read back id and name; they must equal the GO-recorded
   shadow identity, and any mismatch stops the experiment before any write), then apply the migration
   chain (`migrations/*.sql` in filename order, each file's own guard making a partial application fail
   loudly) to the then-current schema version through the adapter's query endpoint, and read back
   `schema_contract` to confirm the version the GO pinned. Lifecycle operations (create/describe/drop)
   name the shadow `database_id` explicitly and nothing else. Loads, all exported from production by
   read-only statements whose responses must prove `rows_written = 0` (the step-2 holdpoint applies):
   for the unit experiment, only the selected subset plus its closure. For the owner experiment, the
   **full owner document** (every `owner_review_entry` row, Film and Person, with stored payloads),
   **every identity fact `classify` reads for any key** — the Film row `'film:'||key`, the redirect row
   for that id, the trusted non-conflicting `film_external_id` rows for tmdb-digit and letterboxd keys,
   and the Person rows by id/`role_id` — including the competing matches that make a key ambiguous, so
   the shadow classification reproduces production exactly; plus **all** W1 affected survivors (not
   only the heaviest) with the name, owner-evidence, redirect, localization-source/dimension and
   authority-marker closure the writers and planner read. Production is never written; its only role
   is the export reads.
4. **Provider experiment.** Drive the existing writer entry points — `mutateFilm`, `writeFilmFacts`,
   `recordLocalizationSources`, `writeFilmLocalizationProjection`, `mergeFilms` for the unit experiment,
   and the owner whole-set `commit` for the owner experiment — against the shadow database through the
   account's D1 REST query path via the reviewed wiring in `scripts/film-search-w2-adapter.mjs`
   (one provider request per real atomic batch, raw meta recorded, no retries; the production instance
   is read-only by construction), with index maintenance active on the shadow schema
   (at the time of W2 the offline test slot opened the retired AIR-808 gate; AIR-877 stage 1 removed the gate, so maintenance is unconditional once both tables exist). The owner experiment runs two commits, reported separately:
   (i) a **representative ordinary edit first** — change one **verified Film** entry's title payload in the shadow
   document (its closure loaded independently of the W1 drift set; the mirror publication runs against a
   local MemoryBucket stub and is reported separately from the D1 batch) and run the whole-set commit, so the ordinary edit and the W1 drift reclassification share
   the one real atomic batch; compare the drift set separately from the edit-affected survivor(s) and
   prove the survivor's index terms/sort moved with the commit by readback (disagreement is a finding, reported as such); (ii) an **unchanged-payload recommit
   control** on the now-aligned shadow, which should show zero drift and prices the ordinary no-drift
   whole-set commit. When W1 reports zero drift, (i) is still run — it is then purely the ordinary
   edit batch, and (ii) its control. Capture per batch: statement count, maximum binds, SQL bytes,
   bound bytes, maximum row/string bytes, elapsed wall time of the provider round trips,
   `rows_written` from every response meta, and the outcome (applied, refused with its code, or
   replayed). A provider refusal is a result, recorded verbatim.
5. **Boundary and recovery.** Every write lands in the shadow database only, after its identity was
   verified against the GO-recorded shadow id/name; production rows_written stays provably 0 across
   the export, and the production-pinned migration operator is neither used nor relaxed. After
   readback, drop the shadow database (recorded in the GO; dropping it touches no production data,
   marker, flag or schedule). Code rollback after W2 changes no data anywhere. If a material provider
   regression appears — a heaviest real batch that does not fit, or the owner commit batch materially
   beyond the AIR-808 S3.6 offline measurement — the evidence goes to the owner with alternatives
   before maintenance is enabled. No speculative optimization and no hard cap is introduced by the
   measurement.

## Phase R2 outline: end-to-end traversal against D1 (harness decided with the R1 evidence)

R1 proves plans and candidate counts; it does not prove traversal. R2 reuses the delivered dark reader
unchanged — `searchFilms`/`filmSearchResponse` in `src/film-search-reader.js` with its real injected
collaborators (`ReadModel.displayTitles`, the authority and identity reads) — via the offline operator
package in `scripts/film-search-r2-harness.mjs` (CLI `classes` / `plan` / `run` / `prove` — `run` emits the W2 operator entry; `prove` rehearses sticky STOP + offline schema-pin (`SCHEMA_PIN`) `runShadowLifecycle` export→load→`displayTitles`→8-class traversal; reuses the reviewed
W2 adapter for exports/load; read-only traversal binding with serial sticky STOP; catalog-fact oracle; shared budget holdpoints).
The exact scoped GO parameters, export closure, binding comparison and **recommended throwaway-shadow
binding** (production read-only cannot prove same-dataset ordered parity under live index maintenance)
are frozen in the
[R2 GO envelope](../evidence/architecture/air-899-s5b-r2-go-envelope-2026-12-12.md); this section remains
the standing procedure it parameterizes. Per representative query class (exact name, prefix, selective
and dense interior substring, short tokens, browse, alphabetical with text, selective watchlist filter):
walk cursors to exhaustion and record pages, empty intermediate pages, the reader `work` object per page
(statements by bucket, driver rows vs probe/hydration rows separately, plan, latency) **and** the provider
`meta` per statement (including collaborator reads; missing meta fails closed); compare the concatenated
sequence, in order and deduplicated, against the brute-force oracle over the same frozen **canonical
catalog** name/sort/filter facts (`catalogFromRows`, not the search index alone). Equality of candidate
counts in R1 is never presented as this proof. R2 needs no second reader and no new runtime surface;
This procedure does not itself start a run. Attempt 7 did, under its own GO, and its retained numbers are in the evidence linked above. Empty continuations, per-page work and per-class provider deltas from that run were not kept.

**Query derivation.** `deriveClassQueries` chooses the eight class queries from catalog names. Gram postings and best-tier counts are accumulated in one pass over those names. The chosen queries, their order and the witnesses stay the ones the per-gram scan produced. The pass is local and does not call Cloudflare. `result.preTraversal` records the local index-image interval, that pass's wall and CPU time, the monotonic delay from the end of the last readback to the first traversal send, and that send's zero-based ordinal in the shared request log.

**Traversal pool.** Catalog reads use the load adapter. The class loop uses `openTraversalSession`: a new `undici` Agent with one connection, the same request log and the same budget. A second Agent does not reuse the load socket. The parent destroys the Agent when the loop finishes and when it stops. A timed-out request is not retried. Sqlite stand-ins have no pool and report `sqlite_stand_in`.

**Shadow schema.** The shadow chain is the numbered files `migrations/0001` through `migrations/00NN`, where `NN` is `SCHEMA_PIN` in `scripts/film-search-r2-harness.mjs`. Statements go out through `rawBatch` as the text `migrationScriptStatements` extracted, comments included. `prepare().bind()` is not used for that text: a literal `?` is part of the script. `node scripts/film-search-r2-harness.mjs schema-dry-run` applies that chain on local sqlite, compares it with sqlite reading the files directly, and does not call Cloudflare. A live preflight still stops when production `schema_contract.version` is not the pin.

**Rebuild mode (opt-in).** The default `indexMode` stays `captured`: the loaded production index is compared with the catalog image and a mismatch stops the run. A separately authorized attempt may pass `indexMode: 'rebuild'`. That attempt still exports the production index, does not load it, reports `writerIntegrity` (a mismatch stays `inconclusive`, because a multi-table export is not a production snapshot), inserts the image rebuilt by `buildFilmSearchRows` (including `src_mask`) and fails closed if that image does not land. Ordered parity then runs against the rebuilt index. `workBound` and `setMax` stay 200 and 500. A reader, load, schema, fence or budget failure is still a STOP, not a pass. When at most 50 Films differ, the operator writes `budget.writerIntegrityPrivate` with `writePrivateWitness` to a mode-0600 file outside the repository before cleanup, and deletes that file when a follow-up GO is declined or finished, or after seven days. The object is not part of `extractStopEvidence`.

**STOP evidence hand-off.** Every R2 operator must keep the `budget` it passes to `runShadowLifecycle`
and, on **any** error (in its `catch`, before the guarded drop), record `extractStopEvidence(budget)`. Do
not make the call conditional on `budget.stop`: checks such as the index-image comparison throw without
latching it. The
export is the only STOP evidence that goes into a dated evidence file. It holds:
- the first STOP context only, which no later queued refusal overwrites. Its `kind` is one of
  `pre_send_refusal`, `in_flight`, `response_validation`, `class_failure` or `phase_failure`
  (`phase_failure` is a phase-only fallback with no SQL).
- phase, class, page, `classElapsedMs`, the per-statement `elapsedMs`, and `requestOrdinal`: the zero-based index in the shared request log of the request that failed, or null when nothing was sent.
- the 16-hex SQL-shape `fingerprint` and the `operation` label (verb plus tables, for example
  `select:sqlite_master`), plus `requestKind`, statement count and bind count.
- the controlled `errorCode` and typed `readerReason`. Each is a code matching `^[a-z][a-z0-9_]{0,63}$`;
  anything else becomes `other`.
- `current`: the class in progress with its page, `firstPageMs` and `classElapsedMs`, so a later-page STOP
  keeps the first-page time.
- `completedClasses`: each finished class as `sanitizeClassEvidence` output (parity, per-page reader work,
  provider deltas, witness without IDs or text), plus `ms` and `firstPageMs`.
- `load`: on `load_refused`, the GO-envelope load diagnostics: `table`, `batchIndex`,
  `attemptedStatements`, `attemptedBytes`, `acceptedBatches`, `acceptedStatements`, `tableStatements`,
  `providerCode`, `providerStatus`, the normalized `reason` and pacer stats.
- `indexImage`: on an index-image STOP (phase `index_image`), the expected and actual term counts plus,
  for each side, row counts by kind, affected Films and Films absent from the exported catalog. No term
  text and no IDs.
- totals, load pacing and title-resolution stats.

Code values come only from `code`/`reason` fields that the adapter, harness and reader set. Message text
never becomes a code; the format check is a second guard.

Do not copy raw provider messages, SQL text, bound parameters, titles or IDs into evidence. Do not
rewrite the operator's error object to replace the typed reason.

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
  drift set of the current document (both sides, film-first survivors, unresolved/cycle/depth-limited
  separate; a depth-limited link makes the set incomplete, and zero drift is a valid measured outcome)
  and W2 replays the complete owner commit carrying that workload on the provider path — with the
  full owner document loaded, including when W1 reports zero drift (then the ordinary-edit commit
  and its unchanged recommit control still run). If the measured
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
