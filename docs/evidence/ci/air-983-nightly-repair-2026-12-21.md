# AIR-983: repair of the red nightly (non-functional) workflow

21 Dec 2026 (UTC). This PR is test-only plus this evidence: no workflow, gate, classification, weight, threshold, flag, Task or production change. Triage base: scheduled run [50794635279](https://github.com/vladimino/iptv-watchlist/actions/runs/50794635279) (`f9a22d02`, 21 Dec 11:52 UTC); every file was reproduced locally on `origin/main` `0974bea1` with `IPTV_TEST_SUITE=non-functional`. Context: [AIR-669 baseline](air-669-tia-baseline-2026-12-21.md) section 3, [AIR-948 final](air-948-ci-3-ci-4-final-2026-12-16.md) (owner-deferred failures). The runtime part of the footer fix is a separate change: [air-983-footer-reads-once-2026-12-21.md](air-983-footer-reads-once-2026-12-21.md).

## Triage of run 50794635279 (6 failing files of 70)

| File | Group | Class | Real cause | Action |
| --- | --- | --- | --- | --- |
| `canonical-catalog-titles-mutation.mjs` | mutation | new, stale anchor | The anchor `catch{...}\n   const tmdb` no longer exists in `src/canonical-catalog-reader.js`: a `tv` branch now sits between the provenance `catch` and `const tmdb` (AIR-936 area). The mutant is unchanged in meaning. | Anchor moved to the provenance statement itself; all 31 mutants killed. |
| `letterboxd-diary-identity-mutation.mjs` | mutation | new, stale anchor | `guarded(lid)` call sites in `src/letterboxd-diary-identity.js` became `await effectEnv(lid)` (AIR-913, Stage C reservation guard). Five anchors missed. | The five anchors and mutants follow the new call shape; the mutant still replaces the guarded env with bare `env`. All 66 mutants killed. |
| `canonical-producer-stage3-matrix.mjs` | performance | new, premise drift | The 40-film long walk ended at epoch 66 in the run and 53 on current `main`: the producer does less work per film after the EPG `film_credits` retirement (AIR-817). Lowering the call limit does not help: below about 1750 the producer stops with `producer_budget_infeasible`. | A `count` fixture option (default 40, other tests unchanged); the walk uses 80 films. Assertions (more than 70 epochs, past `CHAIN_EPOCH_CAP`) unchanged. |
| `film-search-index-unit-budget.mjs` | performance | new, premise drift | "The combined fixture is the heaviest" for `writeFilmFacts` and `recordLocalizationSources`: with 200 owner localization rows the owner protects the display title, so a source write leaves the unit exact and `planFilmIndexMaintained` keeps it (AIR-966): 88 statements against 274 without owner rows. | A `heavy-unowned` scenario (same fixture, no owner rows) carries the heaviest-fixture claim; `heavy-all` asserts the same proof and that the unit-keeping writers keep the stored unit. No limit changed. |
| `catalog-available-retention.mjs` | performance | **owner-deferred** (AIR-948, 16 Dec) | `released marks the composed maps` (line 33) fails exactly as recorded then (stale instrumentation seam). | Not touched. |
| `prediction-p17e-profile.mjs` | performance | deferred file, two new independent causes | Step 1 of the file fails before the deferred out-of-memory step: (a) the legacy footer takes 1,453 D1 invocations at 9,300 rows against the asserted 1,000 (per-chunk authority reads in the Finds overlay; 1,160 on 20 Dec, about 290 added by AIR-905); (b) at 18,800 rows the legacy footer answers 503 `canonical_read_unavailable` because the unique id set exceeds `TITLE_READ_MAX_FILMS` (20,000). | (a) fixed in the separate runtime PR (1,453 to 599 invocations, assertion stays 1,000); (b) is [AIR-994](https://trello.com/c/MJAVLSW7) (PR #1863). Neither is in this PR. |

## Manual run

`workflow_dispatch` on branch head `c3d0186a` (this test repair plus the footer runtime change, before the split): [50906264012](https://github.com/vladimino/iptv-watchlist/actions/runs/50906264012), `failure`. Mutation 30 of 30 and rehearsal green; performance 38 of 40, all 40 files started (none not-started). The two failing files were `catalog-available-retention.mjs` (owner-deferred, untouched) and `prediction-p17e-profile.mjs` (its second cause, 503 at 18,800 rows, is AIR-994). An earlier run on the test-only head `fd0cf945` ([50897470791](https://github.com/vladimino/iptv-watchlist/actions/runs/50897470791)) had the same two failures with the first p17e cause still present.

**The card's "fully green" criterion is therefore not met by this PR alone.** The nightly stays red until the footer runtime PR and AIR-994 land (p17e) and the owner decides on the deferred `catalog-available-retention.mjs`; it must then be re-dispatched on `main`. The first scheduled run after those merges is the natural check.

## Limitations

- Local reproduction ran on one container; CI is the reference for timing.
- No production data was read.

## Final nightly result and the parked file (addendum, 21 Dec 2026)

After the test repair, the footer runtime fix and AIR-994 landed, the manual nightly [50919941082](https://github.com/vladimino/iptv-watchlist/actions/runs/50919941082) on `main` `b8347f83` was green except exactly one file: rehearsal and mutation green, performance failed 1 of 40, `catalog-available-retention.mjs`; `prediction-p17e-profile.mjs` passed.

Owner decision (21 Dec 2026): exclude `tests/catalog-available-retention.mjs` from the nightly with the reason recorded; do not fix, delete or weaken it. Mechanism: an optional `parked` field on its non-functional entry in `scripts/test-classification.mjs` (reason, owner attribution, return condition **AIR-948 resumed or an owner decision**); `selectSuite` skips a parked entry, so no suite runs it, while the file stays in the registry. `tests/test-classification.mjs` pins the parked list to exactly this file, requires the reason and return condition, and checks that no suite plans it, so it cannot drift silently or reappear unnoticed. The performance group now plans 39 files. No threshold, assertion or workflow changed; core suite composition unchanged. The failure itself is unchanged (`released marks the composed maps`, line 33, a stale instrumentation seam, AIR-948). Until the return condition holds the nightly no longer covers this file's WeakRef lifetime check.
