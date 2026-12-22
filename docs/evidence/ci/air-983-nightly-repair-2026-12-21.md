# AIR-983: repair of the red nightly (non-functional) workflow

21 Dec 2026 (UTC). The repair PR (#1853) was test-only plus this evidence; the later addendum at the end records one owner-approved classification change (a parked file), see below. No workflow, gate, weight, threshold, flag, Task or production change. Triage base: scheduled run [50794635279](https://github.com/vladimino/iptv-watchlist/actions/runs/50794635279) (`f9a22d02`, 21 Dec 11:52 UTC); every file was reproduced locally on `origin/main` `0974bea1` with `IPTV_TEST_SUITE=non-functional`. Context: [AIR-669 baseline](air-669-tia-baseline-2026-12-21.md) section 3, [AIR-948 final](air-948-ci-3-ci-4-final-2026-12-16.md) (owner-deferred failures). The runtime part of the footer fix is a separate change: [air-983-footer-reads-once-2026-12-21.md](air-983-footer-reads-once-2026-12-21.md).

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

## `prediction-p17e-profile.mjs` runs at the 300 s limit (addendum, 22 Dec 2026)

**Observed (CI logs).** The file passed in 288.2 s in nightly [50919941082](https://github.com/vladimino/iptv-watchlist/actions/runs/50919941082) (`b8347f83`) and was killed at 300.1 s (`timed out after 300000ms`) in [50926082859](https://github.com/vladimino/iptv-watchlist/actions/runs/50926082859) (`2a2cfa43`), the last failure of that run. The next slowest files took the same time in both runs (about 38 s for `availability-source-refs.mjs`, 34 to 35 s for the next ones), so the runner was not visibly slower; the file simply sits at the limit. Before the footer fixes it failed early (assertion, 503) and never showed its true duration. **Inferred:** the 12 s difference between the two runs is run-to-run variance, not a code change (the two commits between them did not touch the footer path); CI logs carry no per-phase timing.

**Measured locally** (one container, `IPTV_TEST_SUITE=non-functional`, the file's own child processes timed by a throwaway wrapper, total 475 s in the timed run; three plain runs 455 s, 452 s and 488 s, the last one while other tests ran on the same machine, all passing under the 600 s limit). Per phase:

| Phase | Seconds |
| --- | --- |
| bundle build (`build.mjs`) | 0.6 |
| fixture build 9,300 / 18,800 / 21,000 rows (each with about 4,000 real P2 writer commits) | 24 / 27 / 29 |
| footer, 9,300 rows: legacy cold 2.9, warm 5.3, live-heap (GC per statement) 11.8; film_id cold 5.5, warm 10.6, live 64.9 | 101 |
| footer, 18,800 rows: legacy 5.7 / 11.1 / 23.7; film_id 7.1 / 13.4 / 112.6 | 174 |
| footer, 21,000 rows (both routes) | 5 |
| health, Limbo, identity-work and the pair at 70 MB (both routes) | about 114 |

**What was checked for waste.** The migration chain replays in under 1 s per fixture (not worth the AIR-987 template); the bundle is built once by the file (AIR-989's shared bundle does not apply: it is a different build of the profile seam); the three fixtures differ in size and cannot be shared without shrinking a scale; the two film_id live-heap runs are about 40% of the file and are the measurement the 128 MB heap assertion needs; the legacy live runs (35 s) are recorded in the report but not asserted, they were left in place because dropping them would remove reported data and was not required once the limit holds. No repeated fixture, bundle or migration work was found, so no code change reduces the duration without dropping a measurement or a scale.

**Change.** A per-file nightly limit, not a global one: an optional `timeoutMs` and `timeoutNote` on the file's entry in `scripts/test-classification.mjs` (600,000 ms, about twice the CI duration and above the local 455 s), applied by `scripts/run-tests.mjs` only to the non-functional run (the core run of this split file keeps 300 s) and overridden by an explicit `--timeout-ms`. `tests/test-classification.mjs` pins the list of limited files, bounds the value (above 300 s, at most 900 s) and requires the measurement note. No assertion, scale or other file's limit changed.

## Stale anchors now fail in PR CI (addendum, 22 Dec 2026)

**Cause.** Scheduled nightly [51048138077](https://github.com/vladimino/iptv-watchlist/actions/runs/51048138077) on `21de3514` failed only on `canonical-receipted-writers-mutation.mjs`: four anchors no longer existed in `src/` (repaired in #1885). The static preflight `scripts/check-mutation-targets.mjs` already ran in PR CI and pre-commit, but covered two harnesses.

**Change.** The same script now accounts for all 35 `tests/*mutation*.mjs` files; no file with kind `mutation` has another name. A mutation file that is neither covered nor listed with a reason fails the check. Mutants, assertions, classification, weights, gates and workflows are unchanged, and mutants still run only in the nightly.

| Files | Count | How |
| --- | --- | --- |
| Harnesses with a declared mutant list | 30 | list evaluated without running the harness; 28 require exactly one occurrence, `letterboxd-diary-identity` and `canonical-readiness-classes` at least one, as each harness does itself |
| `canonical-producer-driver-mutation.mjs`, `-b.mjs` | 2 | runners without a list; covered through `canonical-producer-driver-mutation-lib.mjs` |
| `prediction-model-input-mutation.mjs`, `prediction-p0-harness-mutation.mjs` | 2 | not covered: the mutants are adapter functions, no source text is looked up |
| `canonical-person-mutation-producer.mjs` | 1 | not covered: a functional core test, "mutation" is the domain word |

**Results** (local, one container).

- `da2c0ca4` (`main`): pass, 2,029 anchors, about 0.1 s.
- Tree of `21de3514` (`--root`): exactly four failures, `mutateFilm`, `mutatePerson`, `recordPersonState` and `recordLocalizationSources` "drops the tail", each with 0 matches.
- The number of mutants read per harness equals the "mutants killed" count of the nightly log wherever the log prints one; three harnesses that gained mutants after `21de3514` differ by that growth.
- In a throwaway copy with every mutated file emptied, all 30 harnesses were reported; with every file doubled, the 28 exact-once harnesses were reported and the two "at least one" harnesses were not.
- `--self-test` fails the check on an uncovered new file (by name and by registered kind), a missing anchor and a duplicated anchor, among other cases.

**Limits.** The check proves that an anchor is found, not that its mutant is killed or still means the same rule; that stays with the nightly. No existing harness declares an expected number of occurrences, so no such option was added. For the few schema mutators that do not use the shared `once` helper, the check applies what the mutator itself asserts and that it changes the text.
