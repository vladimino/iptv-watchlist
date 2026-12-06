# AIR-833: D1-native Predictions P3, canonical model-input adapter and material basis

Captured 5 Dec 2026 (UTC). Level L0: local files and a migrated sqlite D1 stand-in only. No production read or write, no model, TMDB, sync or discovery call, no Task, flag, Access, lease, retry, D1 or R2 mutation, no schema change and no migration. AIR-748 and PR #1222 are untouched.

Scope: node P3 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) (sections 5, 7, 14 to 16). Delivered **dormant**: `src/prediction-model-input.js` is imported by no runtime or script path (asserted by the test). The ordinary runtime reader is unchanged. Contract and field-by-field mapping: [reference](../../reference/domain/prediction-model-input.md).

## What was shown (second review round, v3)

| Obligation (ADR 0245 / card / review) | Result |
| --- | --- |
| Canonical identity boundary | identity, retirement ledger and claims come from the shared catalog seam (`catalogFilmIdentityProofs`, bulk predicates of `catalogFilmIdentityBridge` and `catalogStartedFilm`); retired, ambiguous, elsewhere-claimed, canonical-identity-disagreeing and unresolved claims are typed refusals equal to the single-Film seams; an owner restore revokes a retire; title and names from `displayTitles` and `displayPersonNames` |
| Basis equals the CURRENT P1 contract | the versioned per-fact representation of 0063 at `f0a070b` (state, stored-value digest and source, raw title, credits signature); round-trips through the exact pinned `film_prediction_basis` DDL for both roles; unchanged/changed with no row, lost provenance, missing against unknown; version mismatch unknown; a P1 column change fails the test |
| Coherence scope | material basis fenced by revision token, typed identity read-set and marker (retirement and a competing claim proven without any revision bump); batch input additionally by Person revisions and owner-review generation (`inputCoherent`, `assertBatchInput`); real writers (`mutateFilm`, `recordLocalizationSources`) at every read-order boundary, including the opening revision token before the Film row and Person revisions before names across Films sharing a Person |
| Bounded credit traversal | credits paged by (role, ordinal): first page for the chunk in one statement, keyset pages per Film; names in batches of 80; no ceiling, no truncation; page sizes 1 to 451 give identical records, group equals single; a Film-level resource failure is an honest `unknown`, neighbours unchanged; owner fan-in affects only that Film's title; a shared authority failure fails closed |
| Display-only and EPG create no work (rows 23, 25), edit without EPG changes the basis (row 24) | unchanged; title, poster, URL, alias, Watchlist and real EPG rows do not move the basis |
| Bounded, addressed, canonical-only | statements grow by a small constant per Film and not with the catalog (30 more Films add none); plans scan no real table; no availability, programme, alias, ratings or prediction table is read |
| P0 harness | matrix rows 23 to 25 pass on this adapter; mutants fail an assertion |

Tests: `node tests/prediction-model-input.mjs` (core suite). Mutation checks run by hand, each caught: identity-moved check removed, unknown-state handling relaxed, display witness ignored, credit paging disabled, retirement ignored by the identity seam.

## Limitations

- Offline evidence only: the adapter on the real migrated schema with seeded rows, not production conformance and not X2 (AIR-769 coverage of every field, mandatory before cutover).
- The P1 parents (version, generation) are not pinned: the round trip inserts with foreign keys off, so every column and CHECK of `film_prediction_basis` is proven but not its relations to the version and generation tables.
- G1 to G5 of the reference are open. Coherence covers the canonical writers; an owner-review entry written in place inside one marker generation is not fenced.
- The one scan in the identity seam plan is the shared retirement predicate's `NOT EXISTS` over the owner's append-only ledger.
- P0 matrix `delivery` values are unchanged; row 26 is proven on the adapter side only (the baseline is P10). Local sqlite does not reproduce D1 latency or limits; counters are statement counts.

Documentation impact: the reference page above, `tests/prediction-basis-p1-0063.fixture.sql` (pinned P1 DDL), the [reference domain index](../../reference/domain/README.md), this page, the [evidence registry](../README.md) and the [prediction evidence index](README.md). No ADR change, no Mermaid or architecture diagram change.

[Registry](../README.md). No production write is authorized.
