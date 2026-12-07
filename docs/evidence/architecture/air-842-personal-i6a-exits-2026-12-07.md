# AIR-842: Personal D1 I6a — claim planner and Film aggregate exits (inert), offline

Date: 7 Dec 2026 (UTC). Scope: L0 offline only. No production read or write, no schema apply (no migration number reserved, no SQL changed), no flag, Task or marker change, no activation. `src/canonical-letterboxd-claim.js` and `src/film-aggregate.js` are unchanged; the legacy authority (`ratings_document`/`ratings_view` and its generation) is untouched.

## What was delivered

The two dormant exits of [ADR 0246](../adr/0246-personal-facts-are-d1-native-relational-facts-by-film-id.md) decision 6.3/14 that Stage A needs before its flip, proven offline and wired to nothing:

- `src/personal-claim-planner.js` — `planRelationalLetterboxdClaim`: the live claim proof with the ratings side replaced. Both legacy keys (`lb-<lid>`, `tmdb-<n>`) must resolve through `personal_lineage` to one Film **and** that Film must be the verified TMDB claim owner. Neither side alone proves the pair (`lineage_absent` is `not_proved`; `lineage_conflict`/`lineage_claim_mismatch` are `conflict`), so there is no resolver. Lineage alone is not pair evidence (ADR 0246 decision 2; ADR 0241 decision 4 preserves inferred links as lineage, never as claim proof): a pass also requires an attributed `personal_source_observation` naming the lid for that Film (the admission/baseline attribution outcome) or the already-trusted lid claim itself — a historical inferred pair fails closed `lid_pair_unverified` (open lid conflict: `lid_pair_conflict`) with its lineage preserved. The Film/Person authority gate is reused unchanged (`readAuthority` open, rechecked at return, generation carried on a pass; held or moved throws, `already` included) beside the Personal Stage A marker. The Film-side proof and reasons are the live planner's verbatim; the returned guards are nine conditions (stage + lineage + evidence + conflict-absence combined, plus the eight Film-side conditions) that fit the real writer cap of 12 with the backfill caller's three pins — deliberately not `ratings_domain_authority` or `ratings_view`. Stage A closed/held/moved/absent throws the typed Personal refusal, never a verdict.
- `src/personal-aggregate.js` — `readPersonalAggregateSection`/`readPersonalAggregate`: the FilmAggregate `personal` section from `personal_fact`, captured in ONE indexed statement (Stage A/B markers, the Film's fact rows incl. `rev`, the open-observation level over verified claims), derived through the typed reader's own `deriveFilm` (no second derivation). Token `{stageGeneration, digest}` over the capture; `after()` re-reads the statement (a concurrent write or marker move answers `unavailable`/`generation_moved` for this section only). Coverage is the ADR 0246 vocabulary (`complete`/`partial`/`conflict`/`unavailable`, typed reasons), `diary` stays `history_migration_pending` until stage B opens. A closed stage or absent schema exposes no fact.

Adoption is deliberately not in this card: I2's marker routing calls these exits at the Stage A flip (one authority at a time, never a dual-read), and the compat generation bump remains until its last consumer exits (I6b).

## Scenario matrix and where it is proven

| Area | Test |
| --- | --- |
| Verified pair passes with the projection contradicting it, its `fact_key` index dropped and the legacy authority held; `already` (claim itself is the evidence); both generations on a pass | `tests/personal-claim-planner.mjs` A |
| No second resolver: claims without lineage, one-sided lineage, split lineage, lineage/claim mismatch | planner B |
| Verified-pair invariant: inferred historical pair fails closed `lid_pair_unverified` (lineage preserved), other-Film/pending attribution does not rescue, settle-to-attributed passes, open lid conflict is `lid_pair_conflict` | planner B2 |
| Preserved Film-side proof and reasons (ownership, identity, redirect, retirement, competing claims) | planner C |
| Stale/closed/absent stage and absent schema fail closed typed; Film/Person held throws for `proved` and `already`, marker moved mid-plan throws; nine guards fit the writer cap with the backfill's three pins and refuse a moved lineage row, held stage, withdrawn evidence or competing claim (concurrent write) | planner D |
| Indexed point lookups (query plans), no `ratings_view` read; dormancy vs the real bundle | planner E |
| Typed values: complete-empty, explicit false, explicit none, false+rating, watched true; agreement with the typed reader | `tests/personal-aggregate.mjs` A |
| Coverage: `partial` (open observation), `conflict`, per-Film independence | aggregate B |
| Fail closed: held/mismatched/absent stage, absent schema — no fact exposed | aggregate C |
| Consistency token and fence: concurrent write and marker move between capture and confirm; raced convenience read is `generation_moved` | aggregate D |
| Bounded counted read (2 statements, SELECT-only), indexed plan, no resolver, byte-identical DB (no repair) | aggregate E |
| Legacy independence on one world: live section still answers from `ratings_view`, dormant from `personal_fact`; closed Stage A disturbs neither | aggregate E |

## Limits

Offline SQLite stand-in over the real migration chain plus the staged schema, not a D1 run; the staged schema itself is unchanged and unapplied. No production cardinality, D1 batch-limit or natural-run claim is made. The full-suite status is recorded in the PR (exact HEAD) rather than here.
