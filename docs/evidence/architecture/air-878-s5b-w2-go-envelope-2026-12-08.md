# AIR-878 S5b W2: shadow provider-path experiment GO envelope (prepared, awaiting scoped owner GO)

Date: 2026-12-08 (offline preparation only — no production read, shadow creation, write or drop was
performed or is authorized by this document). Card: [AIR-878](https://trello.com/c/4GJhyRxo).
Procedure: the [W2 section of the film-search measurement runbook](../../runbooks/film-search-measurement.md#phase-w2-the-mandatory-provider-path-batch-measurement-procedure-not-executed-here).
W1 evidence: [AIR-878 S5b W1 actual-D1 measurement](air-878-s5b-w1-measurement-2026-12-08.md) (merged via
PR #1365, squash `b0a34e7b`).

## State at preparation (2026-12-08)

- W1 executed under its scoped GO: schema 69, 14,983 Films, heaviest real unit 43 aliases / 666 chars,
  max redirect fan-in 1, owner reclassification drift **zero and complete** over the 3 Film keys present
  in production `owner_review_entry`. No material writer-workload regression indicated; recorded as
  measured residual per owner decision A, with no new cap, gate or optimization introduced.
- W2 remains **mandatory** before maintenance enablement even with zero drift: the complete atomic
  batches of the heaviest real units and of an ordinary owner commit must be measured on the real
  provider path (activation obligation in `docs/reference/domain/film-search.md`). This envelope is the
  exact proposal for that scoped GO; nothing here executes it.
- Expected scale at execution is tiny by W1 evidence (heaviest unit ≈37 statements by offline slope;
  owner document currently 3 Film entries), but the envelope is written for the catalog as re-read at
  execution time, with stop conditions if it has materially changed (below).

## Exact GO parameters proposed

| Parameter | Proposed exact value |
| --- | --- |
| Production target (reads only) | D1 `iptv`, uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` — identity re-verified before the first export read (describe readback must equal this id+name; mismatch stops) |
| Shadow target (all writes) | New throwaway D1 named `iptv-s5b-shadow` in the same account, created under this GO; returned `database_id`+name recorded in the execution log. A pre-existing database of that name stops the run (never reused; a fresh GO names a dated successor). Every write goes only to the recorded shadow id after identity re-verification |
| Schema pin | Production `schema_contract.version` read at export (69 at W1 capture; re-read at execution). The shadow gets exactly the migration-chain prefix `migrations/*.sql` up to that version, applied file-by-file in filename order through the adapter query endpoint; readback must equal the pin before any load |
| Export caps (production reads) | One request per statement, no retries. Stop when cumulative `rows_read > 2,000,000`. Every response must prove `rows_written = 0`; any refusal, nonzero `rows_written` or cap breach stops the run before the next statement |
| Shadow write accounting | No provider-side cap proposed: every batch is reported (statements, max binds, SQL bytes, bound bytes, max row/string bytes, elapsed, `rows_written` per response, outcome). A provider refusal is a recorded result, not retried |
| Cleanup | Shadow dropped (`DELETE /d1/database/{shadowId}`) after readback and verified gone, in all exits including stops — unless a stop report to the owner explicitly asks to retain it for inspection |

Explicitly **not** used: `scripts/d1-migration-window-production.mjs` (pinned to the production UUID/name,
refuses other targets — not relaxed, not invoked) and any production writer.

## Adapter wiring (exact path)

Execution uses `createD1Adapter` from `scripts/d1-adapter.mjs` (AIR-875) in a short-lived operator
process, constructed with `retries: 0` (the GO forbids automatic repeats) and the target from the
existing `D1_BACKFILL_*` environment names, with `databaseId` set contradictorily to nothing: production
exports use the verified production uuid above, shadow writes use the recorded shadow uuid — the two
never mix in one adapter instance. Reads that must prove `rows_written = 0` go through
`adapter.inspect` where the statement is SELECT-first, and through the same adapter's underlying query
path with the kit's `verify-step` judgement where it is not (the recursive owner statements); either way
the response meta is captured raw. A recording wrapper around the adapter captures, per request, the
rendered SQL and bound-parameter count/bytes (for the offline `measureStatements`-equivalent accounting,
reported in its own column) plus the response meta (`rows_read`, `rows_written`, raw `duration`;
durations are summed unrounded and rounded only for display — the same rounding rule that reconciles
the W1 evidence table's 243 ms row-sum with its 242 ms raw total). The search-index maintenance gate is
opened only inside the harness process by importing `tests/film-search-index-offline-mode.mjs` first
(the process-local test slot); the production bundle's closed gate is untouched.

## Export scope (production reads, exact statements)

All export rows stay in operator-local files; evidence publishes counts/ranks only. Identifiers used to
build IN-lists are derived locally and never published.

Preconditions (stop on any mismatch):
- P1 `SELECT version FROM schema_contract WHERE id = 1` — pin for the shadow chain; must be ≥ 69.
- P2 counts: Films, `owner_review_entry` rows by kind, alias rows — recorded; owner totals differing
  from W1 (Film entries ≠ 3, or schema < 69) stop the run for a fresh GO rather than silent re-scoping.

Unit-experiment subset (ids re-selected locally from the W1 heaviest statements re-run with `film_id`
in the operator session only): rank 1–5 by alias count, rank 1–5 by alias characters, top fan-in
survivor, one median control by alias count. Exports per selected id set: `film`, `film_alias`,
`canonical_revision`, `film_dimension`, `film_localization_source`, `watchlist_film`,
`film_external_id`, plus redirects touching the set (`from_id` or `to_film_id` in set), plus verified
`owner_review_entry` rows whose `identity_link` lies in the selected closure, plus the singleton
authority rows the writers read (`owner_review_authority`, `film_person_authority`).

Owner-experiment whole document: **every** `owner_review_entry` row (Film and Person, stored payloads),
then every identity fact `classify` reads for any key — Film rows `'film:'||source_key`, redirect rows
for those ids, trusted non-conflicting `film_external_id` rows for the tmdb-digit and letterboxd keys,
Person rows by id/`role_id` — **including competing matches** (the export is keyed by input sets, never
by the winning link). Affected survivors are recomputed locally from these exports and must reproduce
the W1 prediction (zero); any difference stops the run before commits. Their closure (aliases, original
titles, localization sources/dimension, revision rows — empty at zero drift) is exported whole.

## Experiment and readback

Unit batches (shadow): `mutateFilm` adding one alias to the rank-1-by-characters Film;
`writeFilmFacts` on the rank-1-by-count Film; `recordLocalizationSources` and
`writeFilmLocalizationProjection` on the median control; `mergeFilms` of the two smallest selected
units. Owner batches (shadow, full document): (i) an ordinary one-title edit — one entry's payload
title changed to a synthetic local-only value, whole-set `commit` — so the edit shares the batch with
any drift; actual affected survivors and packed batch compared against the W1 prediction;
(ii) an unchanged-payload recommit control. Readback: shadow row counts vs export counts per table,
schema version == pin, per-commit outcomes and metrics; final production re-read of P1/P2 counts
proving production unchanged (schema and owner totals identical). Cleanup per the table above.

## Stop conditions

Identity mismatch (production or shadow); schema pin mismatch; any export response with
`rows_written ≠ 0`, a refusal, or cumulative export `rows_read` over cap; owner totals changed since
W1; shadow recomputation disagreeing with the W1 prediction; any provider refusal on a shadow batch
(recorded verbatim, run stops, cleanup still runs). On any stop: report the facts on the card, drop the
shadow, do not widen scope, do not relax the production-pinned operator.

## Explicit non-goals

No maintenance enable, backfill, reader/route activation, schema or flag change, Scheduled Task, or
production write of any kind is authorized by this preparation. Exports are the only production calls,
all read-only and `rows_written = 0`-proved. R1/R2 remain after AIR-877 populates the index, on their
own authorizations. W2 evidence is sanitized counts/ranks/metrics only; identifiers, titles and payload
values never leave the operator's local files.
