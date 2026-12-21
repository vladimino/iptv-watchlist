# AIR-983: repair of the red nightly (non-functional) workflow

21 Dec 2026 (UTC). Test-only repair; no workflow, gate, classification, weight, threshold, flag, Task or production change. Triage base: scheduled run [50794635279](https://github.com/vladimino/iptv-watchlist/actions/runs/50794635279) (`f9a22d02`, 21 Dec 11:52 UTC); every file was reproduced locally on `origin/main` `0974bea1` with `IPTV_TEST_SUITE=non-functional`. Context: [AIR-669 baseline](air-669-tia-baseline-2026-12-21.md) section 3, [AIR-948 final](air-948-ci-3-ci-4-final-2026-12-16.md) (owner-deferred failures).

## Triage of run 50794635279 (6 failing files of 70)

| File | Group | Class | Real cause | Action |
| --- | --- | --- | --- | --- |
| `canonical-catalog-titles-mutation.mjs` | mutation | new, stale anchor | The anchor `catch{...}\n   const tmdb` no longer exists in `src/canonical-catalog-reader.js`: a `tv` branch now sits between the provenance `catch` and `const tmdb` (AIR-936 area). The mutant is unchanged in meaning. | Anchor moved to the provenance statement itself (`provenance.sources:null;}catch{...}`); all 31 mutants killed. |
| `letterboxd-diary-identity-mutation.mjs` | mutation | new, stale anchor | `guarded(lid)` call sites in `src/letterboxd-diary-identity.js` became `await effectEnv(lid)` (AIR-913, Stage C reservation guard). Five anchors missed. | The five anchors and their mutants follow the new call shape; the mutant still replaces the guarded env with the bare `env`. All 66 mutants killed. |
| `canonical-producer-stage3-matrix.mjs` | performance | new, premise drift | The 40-film long walk ended at epoch 66 in the run and 53 on current `main`: the producer does less work per film after the EPG `film_credits` retirement (AIR-817), so the "more than 70 hand-offs" claim no longer holds. Lowering the call limit does not help: below about 1750 the producer stops with `producer_budget_infeasible`. | The fixture is sized by a new `count` option (default 40, other tests unchanged); the walk uses 80 films. The assertions (more than 70 epochs, past `CHAIN_EPOCH_CAP`) are unchanged. |
| `film-search-index-unit-budget.mjs` | performance | new, premise drift | "The combined fixture is the heaviest" for `writeFilmFacts` and `recordLocalizationSources`: in `heavy-all` (200 owner localization rows) the owner protects the display title, so a source write leaves the unit exact and `planFilmIndexMaintained` keeps it (AIR-966): 88 statements against 274 without owner rows. Measured: 480 aliases, 1000 retired, no owners: 332; one owner row: 30. | A `heavy-unowned` scenario (same fixture, no owner rows) carries the heaviest-fixture claim; `heavy-all` asserts the same proof and, for the unit-keeping writers, that the stored unit is kept. No limit changed. |
| `catalog-available-retention.mjs` | performance | **owner-deferred** (AIR-948, 16 Dec) | `released marks the composed maps` (line 33) fails exactly as recorded then; the file is classified as a stale instrumentation seam. | Not touched. |
| `prediction-p17e-profile.mjs` | performance | deferred file, **new earlier failure** | The deferred failure was a V8 out-of-memory in the later `--max-old-space-size=70` health step. The first step now fails before it: legacy footer at 9,300 Discovery rows takes 1,455 D1 invocations against the asserted bound of 1,000 (`prediction-p17e-profile.mjs:57`), a runtime measurement, not a stale test. | Not changed; see the owner decision below. |

## Owner decision: `prediction-p17e-profile.mjs` repaired at the cause (runtime change, minimal)

Owner decision of 21 Dec 2026 (relayed by the Coordinator): fix the legacy footer at the cause, keep the assertion at 1,000 D1 invocations. Cause, measured with `scripts/footer-memory-profile.mjs` (`--route legacy`, built bundle): the Finds overlay in `overlayFindsRatings` (`src/worker.js`) walks the ids in chunks of `FINDS_RATINGS_IN` (80) and each chunk of `RatingsD1.viewItems` repeated the ratings authority reads (`schema_contract`, `sqlite_master`, `ratings_domain_authority`; plus the AIR-905 Stage A probe `stageAOpen`: `sqlite_master`, `personal_stage`) and each chunk of `PredictionD1.projectItems` repeated the prediction marker batch of three. Pre-AIR-905 `b3219395` was already 1,160; `42f713ea` (AIR-905) added about 290 (two per chunk).

Fix: an optional per-request `shared` object (default parameter, so `viewItems.length` stays 3 and `projectItems.length` 4) caches the authority verdict (and the Stage A probe) after the first chunk; `overlayFindsRatings` creates one per loop. The verdict is read once per overlay instead of per chunk, inside the same request; each chunk still reads its own rows, and a refusal on the first chunk aborts the loop as before. Focused proof: `tests/ratings-d1.mjs` counts the prepared statements (first chunk reads authority and probe; each later chunk costs exactly one `ratings_view` read).

| Legacy footer, built bundle | 9,300 Discovery rows | 18,800 rows |
| --- | --- | --- |
| before (`origin/main` `f9a22d02`) | 1,453 invocations | 2,391 |
| after `viewItems` shared only | 742 | 1,126 |
| after both (`viewItems` and `projectItems`) | **599** (625 statements) | **873** |

`film_id` route unchanged: 286 and 354 invocations. Assertion stays at 1,000.

**Second, independent cause (not fixed, needs a decision).** At 18,800 rows the legacy footer answers 503 `storage_unavailable` (`canonical_read_unavailable`) with and without this fix, and already did on `b3219395`: `catalogMetadataFromD1` is called with `canonicalIdentityIds([report,catalog,watchlist,index])` (`src/enrichment.js:2960`) and the unique id set exceeds `TITLE_READ_MAX_FILMS` (20,000) on the legacy route, while the `film_id` route answers 200 with 19,281 members. `prediction-p17e-profile.mjs` asserts a 200 and no degraded block at 18,800 rows on both routes, so the file stays red until the id set is deduplicated or bounded differently, or the cap or the test's scale is changed. Which one is a product and limits trade-off (the cap is a deliberate bound), so it was not chosen here. The test's own comment calls these about 21,000 candidates "inside" the 20,000 caps, which is contradictory.

## Acceptance

## Manual run

`workflow_dispatch` on the pushed branch head `fd0cf945` (test changes only; this evidence is added after it): [50897470791](https://github.com/vladimino/iptv-watchlist/actions/runs/50897470791), `failure` overall. Mutation 30 of 30 green, rehearsal green, performance 38 of 40 green; all 40 files started (none not-started). The only failures are the two files above: `catalog-available-retention.mjs` (owner-deferred, unchanged) and `prediction-p17e-profile.mjs` (deferred file with the new footer invocation finding). **The card's "fully green" criterion is therefore not met**; each remaining failure is listed for an explicit owner decision (keep deferred, or resume: the stale seam in `catalog-available-retention`, the per-chunk authority reads in the legacy footer). The first scheduled run after merge stays red until those two are resolved or the owner changes their disposition.

## Limitations

- Local reproduction ran on one container; CI is the reference for timing. History before `b3219395` is not in this clone, so the first date the footer bound was crossed is unknown.
- No production data was read; the footer figures come from the synthetic fixtures of `scripts/footer-memory-profile.mjs`.
