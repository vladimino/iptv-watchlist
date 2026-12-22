# Availability by `film.id`: natural acceptance (E3) and pinned parity (E4), generation `2b5710e8`

[AIR-852](https://trello.com/c/mkI6Se8k) (E4) and [AIR-851](https://trello.com/c/qQWKb04u) (E3) · read on 22 December 2026, 13:47–13:48 UTC · [ADR 0248](../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md) decisions 12 and 13 · SELECT-only, `rows_written` 0 on every statement · aggregates only.

**Result.** On the generation published on 21 December 2026 every row is attached to a Film that the identity rules accept, and neither legacy path has an answer that the new relation lacks. The pin did not move during the report. **This is one healthy generation. It does not authorize a consumer switch**: the report is re-read on the generation that is current then (see Revalidation), and only about half of the recent generations reached this state.

## Method

`scripts/availability-parity.mjs` holds the statements and the pure verdict. The statements that ran in production were compared with the committed ones by SHA-256 before the first query. They ran through the Cloudflare API, because the session had no local production credentials; the driver around them was a transcription of `runParity`.

A per-Film resolver read of a whole generation is thousands of statements, so the classification is a set-wise SQL twin of the shared resolver. `tests/availability-parity.mjs` proves it on the real migrated schema: named cases, then random identity worlds, compared row by row with `readAvailabilityByFilm`, `resolveAttachments` and `resolveFilmIdentityBatch`. The pair veto is not rewritten in SQL: `classifyClaimLedger` judges it.

The run has one row per (channel, start), so a row is a slot. Two legacy paths are compared:

- **storage key:** the `FilmAggregate` bridge, `film_id` among the Film's authorized Letterboxd ids and `tmdb_<n>`;
- **document TMDB:** the Worker, enrichment, Predictions and Admin bridges, the TMDB id in the sealed programme document for a member, else `tmdb_<n>`.

## Classification of every row

| Class | Sealed | Discovery | Total |
| --- | --- | --- | --- |
| attached | 1,936 | 17,236 | **19,172** |
| unattached | 0 | 0 | 0 |
| stale | 0 | 0 | 0 |
| reference-less | 0 | 0 | 0 |
| **Total** | 1,936 | 17,236 | **19,172** |

The classes sum to the row count of the generation. Every sealed row has a Letterboxd reference (1,933 also a TMDB one) and every Discovery row a TMDB reference.

214 (Letterboxd, TMDB) pairs have a non-assert ledger row. All 214 have the same two-row shape: the old inference-only restriction and the accepted historical inference of ADR 0255. The shared reduction refuses none of them in identity mode, which is the mode the resolver uses.

## Legacy answers against the new relation

| | Storage key | Document TMDB |
| --- | --- | --- |
| same Film, same slot | 19,172 rows, 7,374 Films | 19,171 rows, 7,373 Films |
| intentional new | 0 | 1 row, 1 Film |
| withheld with a reason (unattached or stale) | 0 | 0 |
| given to another Film | 0 | 0 |
| **regressions** | **0** | **0** |

- The one new row belongs to a member whose sealed document still carries a TMDB movie id that an owner decision retired. That id resolves to no Film, so the document path cannot relate the show to a canonical Film. The new relation reaches it through its Letterboxd reference.
- No row is new because decision 4 widened the Film test. All 7,088 Discovery Films of this generation also have a current `discovery_admission`, so the old test would have accepted them. The widening is not exercised by this evidence.
- The sealed document and the sealed rows hold the same 1,936 slots. The generation carries its replay mark, so the completed read takes no rows from an older run.
- The largest Film has 32 rows, below the 50-row cap of both readers.

## Pin

| Item | Before and after |
| --- | --- |
| Published authority | `d1`, `open`, run `2b5710e8-50c5-4e94-9495-217bc49b7176`, generation 545 |
| Film/Person marker | `d1`, `open`, generation 2 |
| Replay mark | 2026-12-21T16:26:54.966Z |
| Rows (SHA-256) | `ee7683bb4d140358630976e2daa79ba34b53c900d12a2192f2693dff84c01520` |
| Identity: verdicts and claims (SHA-256) | `9a9939cfd15754976bf00e2179ba277f57f19f63d8c02136c11d866216d1f2fb` |
| Veto ledger rows (SHA-256) | `4a0fb35c9b3dc407d65cc8de9947d05584e8f8b166eef50ad0056ba7d4665d83` |
| Document keys and slots (SHA-256) | `cedd9efca602fcd2ad7c0d53fc49f176804aeff5d7b9edc94d3dd7eac3d49ded` |
| Evidence ledger, retirement ledger (highest `seq`) | 23387, 4 |

All values were equal before (13:47:05 UTC) and after (13:47:21 UTC). At 13:48:25 UTC the authority, the row digest and both ledger positions were read once more and were unchanged; the claims digest was not repeated then. The report is several statements between two equal captures, not one SQLite snapshot. Film revisions are deliberately outside the identity digest: metadata writes move them without changing a claim, a redirect or a verdict.

Cost: about 48 million rows read over 18 statements, the slowest 1.04 s.

**Revalidation.** The next publication invalidates this pin. Before a consumer switch, run `runParity` with the current run id, after that run has its replay mark and the binder has finished its lap, and require `pass: true` (no invalid reason, no regression, no movement).

## E3 natural acceptance (A1–A6 of the [activation runbook](../runbooks/availability-source-refs-activation.md))

| Check | Reading |
| --- | --- |
| A1 publication complete | EPG `done`, stage `complete`, published run `2b5710e8`, different from the pre-flip run, failure total 0 |
| A2 complete references | 1,936 sealed and 17,236 Discovery rows, 0 reference-less in both, 19,172 attached |
| A3 slot invariant | 0 duplicate (channel, start) |
| A4 replay and binder landed | Replay mark 2026-12-21T16:26:54.966Z; binder lap finished 2026-12-21T17:48:42.250Z with an empty cursor; 0 remaining; lease expired. The Discovery status still reads `stage: partial`; the cause was not investigated here |
| A5 no backfill | Pre-flip run `bc11a1c5-1a16-4be7-a60d-b8b5387f0021`: 18,362 of 18,362 rows reference-less |
| A6 fallback visible | Not triggered: the generation has complete references. The Worker log was not read |

## Generations since activation

| Published (UTC day) | Sealed rows | Sealed attached | Discovery rows (all attached) | Reference-less |
| --- | --- | --- | --- | --- |
| 8 Dec | 1,820 | 0 | 647 | 1,820 |
| 9 Dec | 1,814 | 0 | 324 | 1,814 |
| 11 Dec | 1,665 | 0 | 17,144 | 1,665 |
| 12 Dec | 1,718 | 1,718 | 17,329 | 0 |
| **13 Dec** | 1,827 | 799 (44%) | 115 | 0 |
| 14 Dec | 1,990 | 1,990 | 17,359 | 0 |
| **15 Dec** | 1,962 | 837 (43%) | 469 | 0 |
| **16 Dec** | 1,920 | 739 (38%) | 174 | 0 |
| 17 Dec | 1,783 | 1,783 | 17,065 | 0 |
| **18 Dec** | 1,846 | 778 (42%) | 126 | 0 |
| 19 Dec | 1,812 | 1,812 | 17,356 | 0 |
| **20 Dec** | 1,778 | 924 (52%) | 247 | 0 |
| 21 Dec | 1,936 | 1,936 | 17,236 | 0 |

The first three predate the chunk-layout fix ([RCA](availability-source-refs-layout-rca-air-851-2026-12-12.md)). Of the ten generations since the fix, five (bold) have complete references but only 38–52% of their sealed rows attached and few Discovery rows, because the replay and the binder did not complete on them. A separate RCA is in progress. On such a generation a consumer reading by `film.id` would lose sealed shows that the legacy paths still answer, so parity on one healthy generation is not enough to switch.

## Limits

- The window reader (`readAvailabilityWindow`, for a list, filter or sort) is **not** covered by this result. At the time of the report its product window held 14,158 rows of 6,453 stored Films. Its provisional defaults are 5,000 rows and 40 statements, and the resolver takes at most 16 Films per capture, so with those defaults it would answer this generation as partial or unavailable. The consumer that adopts it has to resolve that first.
- The dormant readers were not executed against production; their equality with the statements is the offline proof.
- The comparison is of shows per Film. It does not compare the fields that each consumer derives from them.
