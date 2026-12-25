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
| health, Limb, identity-work and the pair at 70 MB (both routes) | about 114 |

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

## Limb pair out of memory at 70 MB: the reads hold less (addendum, 23 Dec 2026)

**Failure.** Scheduled nightly [51321544695](https://github.com/vladimino/iptv-watchlist/actions/runs/51321544695) on `7eaceb60` failed only `prediction-p17e-profile.mjs`: V8 heap out of memory in the sequential pair `/api/admin/limbo?limit=25&attention=now`, `/api/admin/identity-work?limit=25`, route `film_id`, at `--max-old-space-size=70`. There was no margin before: the last green commit `213d256d` passed at 70 and failed at 69.

**Cause.** Two things, measured on the 9,300-row fixtures of `scripts/footer-memory-profile.mjs`:

- *Threshold, 70 to 71 (`7eaceb60`) to 72 (`b0356204`).* The heap before the first request grew from 35.4 to 36.7 MB between `213d256d` and `85f108e3`, and every step of the pair moved up by about the same 1.1 to 1.3 MB. This is code growth of the bundle, not a new structure in the request.
- *Live peak, 72.1 to 78.1 MB.* At the same steps the two trees differ only by that baseline (72.1 against 73.2 MB after the evaluation). The other 4.9 MB is a new sample: AIR-1033 added a D1 statement after the identity-work page is cut, `--phases` measures at statements, and at that point the async route still held the rows of the whole Film lane.

What the pair held (forced GC at each step, `film_id`, second request): about 13.5 MB for some 11,400 evaluated issues, nearly 1.2 KB each, because every issue had its own copy of equal evidence, action, threshold, provenance and empty progress objects; the items copied them again. **The first request did leave something for the second to pay for:** the isolate's cached snapshot kept its own observation records beside the list the second request had just read, and the overlay it had already turned into Film records. On the legacy route it kept the whole derived view index (about 12 MB), of which three facts per entry are read.

**Change** (no contract, statement, state, flag or fallback changed):

- `src/domain/data-health.js`: Film and observation issues of one evaluation share one frozen object per equal evidence, action, threshold and provenance, and per undated progress or freshness.
- `src/domain/limbo-inventory.js`: items share what they derive from those parts, and the issues of one Film share its description and links.
- `src/admin/limbo.js`: the cached snapshot takes over the observations just read, does not keep the overlay, and keeps three facts of a view index entry; Film items share one owner-action verdict.
- `src/admin/identity-work.js`: the rows of an in-memory lane live in a function of their own and end with the page.

**Result** (pair, `b0356204` against this change on top of it; MB of `--max-old-space-size`, `--max-semi-space-size=1`; live peak is `--expose-gc --phases` at 128):

| Route | Lowest passing heap before | After | Live peak before | After | Statements / invocations / rows |
| --- | --- | --- | --- | --- | --- |
| `film_id` | 72 (71 fails) | 64 (63 fails) | 78.2 MB | 68.6 MB | 1,430 / 924 / 77,064, unchanged |
| legacy | 70 (69 fails) | 62 (61 fails) | 72.9 MB | 61.2 MB | 252 / 242 / 42,372, unchanged |

The live peak is now in the second load (the observation list is read while the cached one is still held), no longer in the evaluation.

**Same answers.** Status and body of 69 legacy and 61 `film_id` requests are byte-identical before and after on the same fixtures with a frozen clock, and so are the statements, invocations and rows of each request: admin health, Limb (unfiltered, attention, kind, subsystem, cause, several causes, age, an invalid cause) and identity-work (every lane, dispositions, resolved, search), with their next-cursor pages and, on legacy, a pinned page. The Limb next-cursor requests of that set all answer `400 stale_cursor`, before and after (see the finding below), so Limb paging was compared separately with the `~` of the pin escaped: 24 legacy and 18 `film_id` requests, all `200`, byte-identical. `prediction-p17e-profile.mjs` and the nightly scenarios of `footer-memory.mjs` pass with their 70 MB cap and assertions unchanged.

**Limits.** Synthetic fixtures; Node with a capped old space, not workerd; production memory was not measured. The margin at 70 MB is 6 MB on `film_id`; bundle growth will keep consuming it. A cold-isolate request still holds the published programme, its records and the observation list in the isolate caches by design.

**Finding, not fixed here (existing behaviour).** With a coordination read the Limb pin is `L3|...|absent~absent~absent~d1`. `encodeURIComponent` leaves `~` as it is, and `limboDecodeCursor` splits the cursor at the first `~`, inside the pin, so every Limb next page is refused with `stale_cursor` while the observation index is readable and holds records. Reproduced on the fixtures at `b0356204` on both routes; not checked in production.

## The `film_id` footer without Personal facts, and a Finds fixture before the flip (addendum, 24 Dec 2026)

**Failure.** Scheduled nightly [51576055653](https://github.com/vladimino/iptv-watchlist/actions/runs/51576055653) on `ce5c337c`: mutation and rehearsal green, performance failed 2 of 37, `prediction-p17e-profile.mjs` and `watchlist-routes.mjs`. The causes are independent.

**Cause A, product code (dormant).** On the `film_id` route the footer collection had 0 watched and 0 rated against 2,937 and 3,304 on the legacy route. `canonicalFooterIndex` and `personalViewIndex` took the Personal facts from `derivedViewIndex({ratingsOnly:true})`, which only removes personal fields and never reads `personal_fact`; since the Stage A flip its answer is always empty. [#2102](https://github.com/vladimino/iptv-watchlist/pull/2102) (`ca189d5c`) gave the profiler fixture the flipped state and so made the gap visible; it did not create it. Production answers `legacy` at the Predictions route seam (`DORMANT_SEAM`), so no production response was wrong; the defect would have appeared at the P11 route change (AIR-891). `tests/prediction-p17e-bundle.mjs` had pinned both wrong answers as known (footer 0 and 0; a Personal-only Film missing from `/view`), against the [documented `/view` contract](../../reference/api/enrichment.md), so PR CI stayed green.

**Fix A.** Both readers use `personalFactIndex` (`src/enrichment.js`): `RatingsD1.overlayFactView`, the reader the legacy footer already uses, between two gate reads. No new table, cache, flag or fallback. A Stage A flip that is recorded but not open, a facts read that fails and a hold that lands between the pages leave the footer index `degraded` with unknown counts, and `/view` refuses.

| `film_id`, `scripts/footer-memory-profile.mjs`, one request | Before | After |
| --- | --- | --- |
| Footer, 9,300 rows: watched / rated (legacy 2,937 / 3,304) | 0 / 0 | 2,937 / 3,304 |
| Footer, 18,800 rows: watched / rated (legacy 2,666 / 3,000) | 0 / 0 | 2,666 / 3,000 |
| Footer, 9,300 rows: D1 invocations / live peak heap | 256 / 70.1 MB | 311 / 70.8 MB |
| Footer, 18,800 rows: D1 invocations / live peak heap | 288 / 78.0 MB | 340 / 78.4 MB |
| `/view`, 9,300 rows: D1 invocations / live peak heap / body | 274 / 69.0 MB / 5.13 MB | 420 / 76.1 MB / 5.96 MB |
| `/view`, 18,800 rows: D1 invocations / live peak heap / body | 274 / 69.3 MB / 5.13 MB | 406 / 75.9 MB / 5.72 MB |

The legacy footer and `/view` of the same fixtures give the same collection, statements, invocations, rows and body size before and after.

**Other readers of the empty index.** `LetterboxdFacts.readJSON` of the view index has four callers, none of which reads it once Stages A and C are open: `diaryView` takes the relational facts, `applyFilmsListScan` returns `retired`, `applyWatchlistScan` returns `retired` or refuses, and `commitBaselineChunk` takes its row path before the read. They are unchanged.

**Cause B, fixture only.** Since [#2037](https://github.com/vladimino/iptv-watchlist/pull/2037) (`96b95313`) the Finds page needs an open Stage A; the nightly scenario `watchlist-cast-cohort` never opened it and got `503 published_epg_unavailable`. Behind that refusal was a second one, `503 not_sealed`: the open stage also needs sealed Watchlist listing evidence. The scenario now has both, as the other Finds cases of the file do; its size and assertions are unchanged.

**Not only at night.** The core test `tests/prediction-p17e-bundle.mjs` (PR CI) now requires, with Stage A open, the same collection on both routes, including a watched Film that is in no published document, the Personal-only Film under both of its keys in `/view`, and the refusals above. On the previous product code it fails on each of the first two.

**Checked.** The whole performance group as the workflow runs it (`npm test -- --suite non-functional --kind performance --jobs 1 --continue-on-failure --isolate-measurements`): 37 of 37 files passed in 1,113 s, with every cap unchanged (`prediction-p17e-profile.mjs` 417 s, `watchlist-routes.mjs` 42 s). Locally; the next scheduled run on `main` is the acceptance.

**Limits.** Synthetic fixtures and Node, not workerd; no production read. While no Stage A flip is recorded at all, both routes still count no Personal facts (the behaviour of the legacy footer, not changed here). `/view` at `film_id` lists the whole Personal key set by contract, unlike the page-bounded legacy `/view`; its size is a point to check before P11.

## A surviving mutant after the name bridge retirement (addendum, 24 Dec 2026)

**Failure.** The manual nightly [51592267756](https://github.com/vladimino/iptv-watchlist/actions/runs/51592267756) on `803d4ff0` (with the fixes above) passed performance (37 of 37) and rehearsal and failed 1 of 44 mutation files: `admin-live-reader-mutation.mjs`, surviving mutant "a historical name stays provisional". The scheduled run of the same day was on `ce5c337c`, before the cause.

**Cause, test coverage only.** The rule that an accepted name below the external tier reads as `provisional` was covered by one Person whose accepted name was a dictionary-era row. [#1857](https://github.com/vladimino/iptv-watchlist/pull/1857) (`952ffda8`, AIR-980) retired that tier, so the Person now reads as `missing` and no fixture Person had an accepted provisional name. The product rule is unchanged and still needed for validated AI names.

**Fix.** `tests/admin-live-reader.mjs` has one Person with a validated AI name and requires its value and the `provisional` status; the mutant is renamed to what it now checks. All 20 mutants are killed. The mutation text and the mutant list are otherwise unchanged. The anchor preflight cannot see this class: the anchor was present, only its coverage was gone.

## Green manual run and the new schedule (addendum, 24 Dec 2026)

The manual run [51596644180](https://github.com/vladimino/iptv-watchlist/actions/runs/51596644180) on `41d68ba7` is green: performance 37 of 37, mutation 44 of 44, rehearsal 2 of 2; the longest group took 709 s.

The scheduled runs of 22, 23 and 24 December were red for different causes, introduced or exposed by merges since the previous repair; 92 merges lay between `af1ba894` and `ce5c337c`. The owner decided on 24 December 2026 to run the same set every 4 hours (`17 */4 * * *`) instead of once a day. The set, limits and gates are unchanged. This narrows the search after a failure; it does not prevent one.

The eight scheduled runs of 17 to 24 December started between 10:04 and 11:52 UTC for the 04:17 slot, so real start times and the number of runs per day have to be observed.

## First run of the 4-hour schedule (addendum, 24 Dec 2026, evening)

**Failure.** Scheduled run [51669097620](https://github.com/vladimino/iptv-watchlist/actions/runs/51669097620) on `9ea013b8`, 56 merges after the green `41d68ba7`: rehearsal green, performance 35 of 37, mutation 43 of 44. It started at 21:21 UTC; no run started for the 16:17 slot before that. Both causes are in tests; no product code changed in the repair.

**Cause 1, synthetic fixture.** `footer-memory.mjs` and `prediction-p17e-profile.mjs` found the footer block `ratings` degraded. [#2167](https://github.com/vladimino/iptv-watchlist/pull/2167) (`0d24f292`, AIR-1039) removed the `ratings_document` reads, so the queue, cursor and run record need Personal Stages B and C, and `scripts/footer-memory-profile.mjs` opened only Stage A. The block is clean on the parent commit `86e27ebe` and degraded on `0d24f292`. The fixture now has Stages A, B and C open at their flip generation; both routes answer with no degraded block and the same collection (2,937 watched, 3,304 rated at 9,300 rows).

**Cause 2, lost coverage.** In `letterboxd-diary-identity-mutation.mjs` the mutant "TMDB detail agreement is skipped" survived. [#2196](https://github.com/vladimino/iptv-watchlist/pull/2196) (`9ea013b8`, AIR-1107) stopped comparing title and year and removed the only two Diary cases that reached that line. The remaining rule (the document is that movie id and not a TV document) is still in the code. `tests/letterboxd-diary-identity.mjs` (core) now has a case for a different id and one for a TV document.

**Harness gap found on the way.** This harness did not run its tests on the unmutated module, so a test that already fails made it report every mutant as killed. It now requires the three tests to pass first.

## A mutation file outgrew the file limit (addendum, 25 Dec 2026)

**Failure.** Scheduled run [51739154917](https://github.com/vladimino/iptv-watchlist/actions/runs/51739154917) on `68ddf0b6` (06:24 UTC): performance and rehearsal green, mutation 42 of 43. `person-search-index-operator-mutation.mjs` was stopped at the 300 s file limit.

**Cause.** Growth, not a hang. The file took 194 to 225 s in the four runs before. [#2227](https://github.com/vladimino/iptv-watchlist/pull/2227) (`a76d8c84`, AIR-980) made the test that every mutant runs about twice as long and added 7 mutants (52 to 59). The independent review measured that test alone: about 9 s before, 15 s with the new source and the old cases, 19 to 20 s with both. The larger part is therefore the operator itself: every `readContext` now calls `readPersonSearchSchemaPin`, which reads `sqlite_master` and tokenises trigger SQL again on each closure pass, about 16 ms per call on the SQLite stand-in. For an owner-only operator this is acceptable; the cost on production D1 was not measured. A local run without the limit killed all 59 mutants and none ran longer than 24 s.

**Repair.** The harness is a library with three part files, the pattern of `canonical-producer-driver-mutation`. Each part checks every anchor and the unmutated test first, then runs its third (20, 20 and 19 mutants). Two halves took 115 s and 105 s alone on a local machine, which the review judged too close to the limit beside other heavy files on CI. No mutant was removed and the 300 s limit is unchanged. The full group is run on the branch before merge; the part times are in the pull request.

## The same harness on a slow run (addendum, 25 Dec 2026, afternoon)

**Failure.** Scheduled run [51809675333](https://github.com/vladimino/iptv-watchlist/actions/runs/51809675333) on `fc63d56d` (15:48 UTC): performance and rehearsal green, mutation 44 of 45. `person-search-index-operator-mutation-b.mjs` was stopped at 300 s; the other two parts took 279 s and 247 s. This describes attempt 1. The controller re-ran the mutation job once on the same commit for comparison: attempt 2 passed in 944.1 s of wall time with the parts at 282, 239 and 209 s, so the run now shows success. That is not a green scheduled run for the acceptance of AIR-983.

**Two causes together.** First, the whole mutation group was slower: 1,073.5 s of wall time against 651.7 s that morning, and most mutation files took 1.4 to 1.8 times as long (median about 1.6), files that did not change included. The performance group, on another runner, took 1.07 times as long. A slow shared runner is the likely explanation, not a proven one. Second, [#2239](https://github.com/vladimino/iptv-watchlist/pull/2239) (`dd14aa9e`, AIR-980) added the self-running pass to the test that every mutant runs. That test took 20 s that morning and 27 s now, alone on the same machine type, and the three parts slowed down 1.85 to 2.2 times, more than nearly all other files.

**Repair.** More part files would only move the limit, because every mutant ran the whole growing test. The test is now two core files of about 12 s each: `person-search-index-operator.mjs` (sections 1 to 12) and `person-search-index-operator-pass.mjs` (sections 13 to 20), with the shared scratch world in `tests/support/person-search-operator-fixture.mjs`. All 217 assertion calls are kept. The harness runs first the file that is expected to kill the mutant and the other one only when the first passes, so a mutant still survives only when both pass. Of 60 mutants, 40 die in the first file and 20 in the second.

| Part (alone, same machine) | Before | After |
| --- | --- | --- |
| 1 | 85 s | 48 s |
| 2 | 92 s | 53 s |
| 3 | 76 s | 52 s |

No mutant was removed and the 300 s limit is unchanged.

## The next file near the limit (addendum, 25 Dec 2026, evening)

In the green branch run [51819765438](https://github.com/vladimino/iptv-watchlist/actions/runs/51819765438) `canonical-producer-driver-mutation.mjs` took 279.2 s and its `-b` part 259.3 s, against 172.9 s and 155.2 s in the morning run. The code did not slow down: `canonical-producer-driver.mjs` and three mutation files took the same time on one local machine on the morning commit `7dbf4a4b` and on the evening branch (differences under 3 %). All three mutation jobs of the afternoon were slow (944 to 1,074 s of wall time against 652 s), so runner speed can differ by about 1.6 times and a file needs that much margin.

The driver check now runs in three parts instead of two (39, 38 and 38 of 115 mutants). Every part still runs the baseline twice and the neutral control. No mutant was removed and the 300 s limit is unchanged.
