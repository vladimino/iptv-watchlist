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
  largest single export read 52,076 rows). The cap check ran before every export. The figures are
  **cumulative from one retained ledger**, split per attempt in [Read accounting](#read-accounting-per-attempt-and-cumulative).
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

## Read accounting: per attempt and cumulative

The retained ledger lists every export in order (58 in total). Exports 1–53 (selection, closure and
authority/baseline reads) were made once, during attempt 1, and **reused** by attempts 2 and 3: each retry
re-ran only the preflight pair (identity read and a `rows_read` probe) and did not re-export the closure.
Attempt boundaries are inferred from the ledger order and from the totals each stop report gave on the
card; the ledger itself carries no attempt tag.

| Attempt | Exports (ledger #) | Incremental rows_read | Incremental provider ms | Cumulative rows_read | Cumulative provider ms |
| --- | --- | --- | --- | --- | --- |
| 1 | 54 (#1–54) | 261,312 | ≈ 485.2 | 261,312 | ≈ 485.2 |
| 2 | 2 (#55–56) | 26,223 | ≈ 1.1 | 287,535 | ≈ 486.3 |
| 3 | 2 (#57–58) | 26,224 | ≈ 3.2 | 313,759 | 489.5 |

The first two rows equal the totals reported on the card at each stop (they were cumulative at that
moment); the third is the final cumulative. Nothing beyond the ledger is claimed. Cumulative rows read are
15.7 % of the 2,000,000 cap and 0.41 % of the 120,000 ms cap, with `rows_written = 0` on every export. Each
attempt was a separate run started after its own explicit owner decision (reported by the executor, not
independently witnessed); the stop and cleanup reports and the owner re-authorizations are comments on
[AIR-878](https://trello.com/c/4GJhyRxo), the shadow of each stopped attempt having been dropped and
verified gone before the next.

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
  W1 offline-slope estimate (≈ 37 statements). The statement counts, rendered SQL bytes and total binds of
  all six batches equal the offline sqlite stand-in pass over the same exported rows exactly (offline is not
  a provider result).
**Per-batch limit-relevant sizes.** The retained provider summary (307 requests) holds only per-statement
`rows_read`/`rows_written`/`duration`, status, statement count and wall time; it does **not** keep
per-statement SQL, binds or bytes, so these were **not recorded from the provider requests**. The columns
below come from a retrospective offline re-run of the same writers over the same exported rows (no cloud
call), which reproduces the provider batches' statement counts, rendered SQL bytes and total binds exactly;
they are offline-derived and labelled so. "Rendered" is the SQL text with literals inlined (as sent in a
`{batch:[…]}` request); bound bytes are the UTF-8 bytes of the bound values.

| Batch | Max binds per statement | Total binds | Bound bytes (all values) | Max single bound string (B) | Max rendered statement (B) | Rendered SQL total (B) |
| --- | --- | --- | --- | --- | --- | --- |
| U1 | 100 | 2,589 | 11,543 | 46 | 989 | 25,107 |
| U2 | 100 | 2,593 | 11,644 | 46 | 989 | 25,474 |
| U3 | 100 | 144 | 784 | 29 | 884 | 3,761 |
| U4 | 100 | 144 | 791 | 29 | 884 | 4,155 |
| O1 | 100 | 238 | 21,384 | 6,389 | 20,542 | 25,208 |
| O2 | 42 | 45 | 20,426 | 6,389 | 20,542 | 22,230 |

Unit batches reach exactly 100 binds in their largest statements (batched multi-row inserts), at the
provider's per-statement bind ceiling; all six succeeded, but this means the ceiling is exercised by the
writers rather than far from it. Peak statement size is the owner document row (≈ 20.5 KB, a single
6.4 KB string value inside it). Per-statement binds/bytes on the provider side, and the exact serialized
request body size, are **unknown** (not retained).

- Index readback after O1: the survivor of the edited entry had 0 term rows before (the production index is
  not populated yet) and 36 after; `film_search_sort` changed; the Film-search readback state is `exact`
  and the new normalized title has its name row. The index moved in the same atomic owner batch.
- Drift versus edit impact. **The separate pre-commit shadow reclassification required by the envelope was
  not run**, so there is no provider-side drift recomputation. What is retained: the pre-image owner export
  (`O1`, 3 Film and 4 Person entries, all `verified` with a non-null identity link, i.e. no key was
  unresolved or ambiguous before the edit) and, from an offline re-run of the same `commit` over those exact
  rows, an edit-affected set of **exactly one Film key (the edit target)**: the owner write batch
  (13 statements in that re-run, against 14 in the measured request; the one-statement difference is not
  explained from retained records) carried 4 index statements, all for that one
  Film, and 2 owner-row statements. The other two Film keys produced no index statements. W1's zero-drift
  prediction (3 `unchanged_verified`) therefore stands as the only classification evidence for them. The
  actual inserted links/states of the provider O1 request are **not retained** (no per-statement SQL), so an
  exact link-and-state parity of the provider batch with the offline one is **unavailable**; matching
  statement counts and bytes is consistent with parity but does not prove it.

## `mergeFilms`: refusal by selection (fixture limit)

`mergeFilms` was **not run**. From the exports, all 20 candidates ranked by alias count have a
`film_generation` row (18 also an EPG last-airing row), which the merge batch asserts absent for the retired
Film; none is a redirect source and none has a retirement, rated or LID admission row. No eligible pair
exists, so this step is recorded as a genuine refusal by selection, as the envelope provides; no evidence
was manufactured and no authoritative row omitted. The merge batch is therefore **not** priced by W2.

## Disposition (owner decision A)

Measured on the provider path: the heaviest real unit batch by bytes is U2 (`writeFilmFacts` localization
source): 37 statements, 25,474 B rendered, 2,593 binds, 169 ms wall, 1,548 `rows_written` including index
writes; U1 is 37 statements, 25,107 B, 2,589 binds, 114 ms wall, 1,035 `rows_written`. The whole-document
owner commit is 14 statements (ordinary edit, 109 `rows_written`, 193 ms wall) and 5 (unchanged). No
batch was refused or split. There is no comparable pre-change baseline in this evidence, so **no
regression ratio is claimed** in either direction. **No cap, gate, optimization or new materialization is
introduced or proposed** and nothing here is a latency or row-count threshold. Coverage is limited to what
was run: U2 exercises the localization-source path only, with metadata provenance at the chain default (not
`enforce`), so metadata-write and enforce-mode batches are **not measured**; `mergeFilms` is not measured.
W2 supplies provider-path numbers for the four Film unit writers and the owner commit on an empty index.

## Limitations

- The shadow index was empty before the batches (the production index is unpopulated); unit batches
  therefore replace a unit that did not exist before, except where noted by the alias rows themselves.
- Authority, receipt and CAS state are synthetic (U10); no byte-equivalence with production control state
  is claimed. Production `enforce` provenance mode was not reproduced (affects metadata writes and merge).
- The envelope's pre-commit shadow reclassification was not run; the drift/edit split rests on W1 (drift 0),
  the retained pre-image states and the offline re-run described above. Per-statement binds and bytes are
  offline-derived, not provider-recorded.
- Follow-up outside W2 (not a blocker): `migrationStatements` in `scripts/discovery-production.mjs` splits
  triggers containing `CASE … END` at the inner `END`, and `renderSql` in `scripts/d1-adapter.mjs` treats a
  literal `?` as a bind; both are shared-tooling defects to be tracked separately.
- Single run, one real catalog sample (3 owner Film entries); wall milliseconds include the operator host's
  network path and are not a service latency claim.
- R1/R2 reader measurement remains after the index is populated (AIR-877) on its own authorization.
