# AIR-878 S5b W2: shadow provider-path writer measurement (execution evidence)

9 December 2026, phase W2 of the [S5b measurement runbook](../../runbooks/film-search-measurement.md),
executed under the scoped owner GO recorded on [AIR-878](https://trello.com/c/4GJhyRxo) against the
approved [W2 GO envelope](air-878-s5b-w2-go-envelope-2026-12-08.md) (blob `4ffdd31e`, merge
`43cdede0`). Production D1 `iptv` was **read only**; every write went to a throwaway shadow database
that was dropped and verified gone. This page holds counts, sizes and provider metrics only: no title,
alias, query term, document payload or film/person identifier left the operator's local files, and the
shadow database id is not published.

## Procedure fidelity

- **Production reads.** Identity (`iptv`, `3fba0e0a-…`) re-verified before the first read. 58 read-only
  exports, one request each, no retries, through the read-only instance of
  `scripts/film-search-w2-adapter.mjs`; every response carried actual numeric `rows_read`, `rows_written`
  and `duration` and `rows_written = 0`. Accumulated over the whole W2 operation including three setup
  attempts: **313,759 rows read, 489.5 ms** provider duration (caps 2,000,000 rows / 120,000 ms; the
  largest single export read 52,076 rows). The cap check ran before every export.
- **Execution pin.** Production `schema_contract.version` re-read = **71** (≥ 69, not above the highest
  repo migration 0071). Execution commit: main `e9857f5` at the start of the run. The shadow received the
  migration chain prefix to exactly 71, file by file, and read back 71.
- **Preconditions at execution.** Owner `film` entries = 3 (equals W1), owner `person` entries = 4 (new
  baseline, no equality claim), alias rows 11,217 (equals W1). Films 14,993 at the start versus 14,983 at
  W1 (organic growth; the envelope stops on a changed owner Film-entry count, not on catalog growth).
- **Selection** reproduced W1: heaviest unit 43 aliases / 666 chars, top redirect fan-in 1, median alias
  bucket 1; S0–S4 ran as separate statements as the envelope requires.
- **Shadow.** A new throwaway database `iptv-s5b-shadow` in the same account (the name was free), identity
  (id + name) read back before the first write; every write was addressed to that id through the writable
  adapter instance (retries 0, one provider request per real atomic batch, never split). The
  production-pinned `d1-migration-window-production` operator was neither used nor relaxed. The
  maintenance gate was opened only in the harness process (offline test slot); the production bundle's
  gate is untouched. The mirror publication of the owner commit used a local in-memory bucket (1 object
  stored, reported apart from the D1 batch).
- **Cleanup.** Describe re-verified id + name, `DELETE` returned 200, a following `GET` returned 404 and the
  name list no longer contained the database.
- **Production sanity re-read** (a sanity check, not a byte-identity proof): schema 71, owner Film entries
  3, owner Person entries 4, alias rows 11,217; Films 14,998 (organic growth since the start).

No production write, R2 write, migration, flag, maintenance enable, backfill, activation, Scheduled Task,
lease reset or R1/R2 operation was performed.

## Setup attempts (stops, reported as they happened)

| Attempt | Outcome |
| --- | --- |
| 1 | Stopped before any measurement: the operator harness rendered a migration DDL containing a literal `GLOB 'film:?*'` through the adapter's bind renderer and refused locally (`Missing SQL parameter`) before sending file 0016. Harness defect; migration files 0001–0015 had been applied to that shadow. Shadow dropped and verified gone. |
| 2 | Stopped by a provider refusal on a shadow batch (HTTP 400, `incomplete input: SQLITE_ERROR`). Cause: the harness splitter (`migrationStatements` of `scripts/discovery-production.mjs`) closes a trigger at the `END` of an inner `CASE … END`, so 12 of 1,183 statements went out as truncated trigger bodies; the offline stand-in re-joined the pieces, so it could not catch this. Shadow dropped and verified gone. |
| 3 | Completed. A trigger-aware splitter (BEGIN and CASE open, END closes) gives 1,166 statements, each complete on its own; applied one statement per call it yields version 71 and objects whose normalized SQL equals the schema built from the raw files. |

Each stop was reported on the card and resumed only after an explicit owner decision. The repository
splitter defect for triggers with `CASE` is outside this card and was not changed.

## Shadow build (attempt 3)

| Step | Provider requests | Statements | rows_written | Wall ms |
| --- | --- | --- | --- | --- |
| Migration chain to 71 (one atomic batch per file) | 71 | 1,166 | 3,478 | 10,764 |
| U10 synthetic setup (baseline loading→verified; film/person authority r2→prepared→d1, generation +1 each step; own empty-history receipt watermark and seal; owner authority d1/gen 1) | 1 | 7 | — | — |
| Load of the selected closure and the whole owner document | 47 | — | 12,538 | 6,667 |

Per-table count readback of 32 loaded tables against the export counts: **0 mismatches**. Production
authority and receipt facts (including the historical receipt watermark and seal) were recorded only,
never loaded and never a stop condition; the shadow's authority generations are synthetic and labelled so.
The production metadata-provenance mode is `enforce`; the shadow keeps the chain default, which matters
only to metadata writes and `mergeFilms` (see below).

## Measured provider-path batches

Each row is **one real atomic batch in one provider request**. `rows_read`/`rows_written` are the provider
meta summed over the batch's statements (D1 counts index writes in `rows_written`); `provider ms` is the
summed provider `duration`; `wall ms` is the request round trip from the operator host. The reads column
is the separate single-statement reads the writer issued around the batch.

| Batch | Statements | SQL bytes | Binds | rows_read | rows_written | Provider ms | Wall ms | Reads (requests / rows) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| U1 `mutateFilm` +1 alias, heaviest Film by alias characters (43 aliases) | 37 | 25,107 | 2,589 | 532 | 1,035 | 9.178 | 114 | 16 / 1,824 |
| U2 `writeFilmFacts` localization source, heaviest Film by alias count | 37 | 25,474 | 2,593 | 1,556 | 1,548 | 6.569 | 169 | 25 / 1,839 |
| U3 `recordLocalizationSources`, median Film | 12 | 3,761 | 144 | 39 | 56 | 1.641 | 117 | 15 / 1,787 |
| U4 `writeFilmLocalizationProjection`, median Film | 14 | 4,155 | 144 | 91 | 81 | 2.450 | 122 | 37 / 1,827 |
| O1 owner whole-set `commit`, ordinary one-title edit (3 Film + 4 Person entries) | 14 | 25,208 | 238 | 75 | 109 | 6.864 | 193 | 49 / 7,072 |
| O2 owner whole-set `commit`, unchanged recommit control | 5 | 22,230 | 45 | 26 | 31 | 1.548 | 136 | 31 / 4,410 |

- No batch was refused or split; the heaviest real unit batch is 37 statements / 25.5 KB, in line with the
  W1 offline-slope estimate (≈ 37 statements) and an order of magnitude below the fixture anchor of 480
  aliases. The statement counts and SQL bytes of all six batches equal the offline sqlite stand-in pass over
  the same exported rows exactly (offline column labelled offline; it is not a provider result).
- Index readback after O1: the survivor of the edited entry had 0 term rows before (the production index is
  not populated yet) and 36 after; `film_search_sort` changed; the Film-search readback state is `exact`
  and the new normalized title has its name row. The index moved in the same atomic owner batch.
- Drift versus edit: W1 predicted zero reclassification drift (3 `unchanged_verified` keys). The offline
  stand-in over the same exported rows produced index statements for **exactly one Film, the edit
  target**; the harness did not run a separate pre-commit drift recomputation on the shadow itself (a
  limitation, below).

## `mergeFilms`: refusal by selection (fixture limit)

`mergeFilms` was **not run**. From the exports, all 20 candidates ranked by alias count have a
`film_generation` row (18 also an EPG last-airing row), which the merge batch asserts absent for the retired
Film; none is a redirect source and none has a retirement, rated or LID admission row. No eligible pair
exists, so this step is recorded as a genuine refusal by selection, as the envelope provides; no evidence
was manufactured and no authoritative row omitted. The merge batch is therefore **not** priced by W2.

## Disposition (owner decision A)

The measured writer residual is small: the heaviest real unit batch is 37 statements, 25.5 KB, 2,589 binds,
≈ 114 ms wall, 1,035–1,548 `rows_written` including index writes; the whole-document owner commit is 14
statements (ordinary edit) and 5 (unchanged). No refusal, no split, no material regression is indicated, so
**no cap, gate, optimization or new materialization is introduced or proposed** and nothing here is a
latency or row-count threshold. W2 satisfies the writer-readiness obligation for the Film unit writers and
the owner commit; the `mergeFilms` batch remains unmeasured on the provider path.

## Limitations

- The shadow index was empty before the batches (the production index is unpopulated); unit batches
  therefore replace a unit that did not exist before, except where noted by the alias rows themselves.
- Authority, receipt and CAS state are synthetic (U10); no byte-equivalence with production control state
  is claimed. Production `enforce` provenance mode was not reproduced (affects metadata writes and merge).
- Pre-commit drift was not recomputed separately on the shadow; the drift/edit split rests on W1 (drift 0)
  and the offline stand-in.
- Single run, one real catalog sample (3 owner Film entries); wall milliseconds include the operator host's
  network path and are not a service latency claim.
- R1/R2 reader measurement remains after the index is populated (AIR-877) on its own authorization.
