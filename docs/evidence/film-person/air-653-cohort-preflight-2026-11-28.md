# AIR-653: the first bounded read-only production capture of the historical bridge-only cohort (28 Nov 2026 08:57 UTC)

Dated, sanitized record of one read-only production capture of the [AIR-652](air-652-prediction-alias-bridge-cohort-preflight-2026-11-25.md) design, run by the executor under the Controller's handoff for a bounded read-only preflight ([handoff](https://trello.com/c/YSPVkb1M#comment-6b0a92fcb065c5a1c9e2f01d)). Times are UTC. Card: [AIR-653](https://trello.com/c/YSPVkb1M). It authorizes nothing: **a complete capture is not an eligibility proof, and no allowlist exists.** The exact lid-to-movie result stayed in a private file outside the repository and is not recorded here.

## What ran

The AIR-652 capture and its oracle (the unchanged claim planner on a private sqlite snapshot of the captured rows), through a read-only wrapper over the AIR-647 counted database: single `SELECT` statements, one shared statement and row budget charged before every statement, indexed predicates only, a second capture and a repeated discovery to fence movement. No Letterboxd or TMDB request, no write, flag, Task or lease. Caps: the AIR-652 defaults (300 statements, 6,000 rows reserved, 2,000 pointer rows per discovery pass, 64 candidates). Run 08:57:15 to 08:57:43 UTC against D1 `iptv` after the 0055 apply and its readback. No witness scope was supplied.

**Tool state at the time.** The wrapper was an uncommitted-to-`main` local build (the code is delivered by [PR #1078](https://github.com/vladimino/iptv-watchlist/pull/1078) and was independently reviewed only afterwards). That build (a) did not check the schema and index predicates before its reads, and printed the 0055, 0040 and unbounded-planner texts as a static list; (b) required a named archive scope for any eligible class. PR #1078's review required both to change; the corrected tool is not the one that produced these numbers.

## Result (capture decision `complete`, read set unmoved between the two passes)

| Fact | Value |
| --- | --- |
| Keys in the cohort | 15 (`bridge_resolved` 15, `bridge_unresolved` 0) |
| Pointer keys excluded as already holding a trusted `letterboxd` claim | 410 |
| Planner verdicts | 15 `pass` (no `conflict`, no `not_proved`) |
| Classes | `unknown / witness_scope_missing` 15; `eligible_in_scope` 0 |
| Distinct Films (resolved canonical ownership) | 15; unresolved owners 0 |
| Bridge-only (no second `tmdb_<n>` pointer) / dual / differing values | 4 / 11 / 5 (equal to the AIR-627 census) |
| Witness section | the digest of the empty list: no `film_rated_admission` row exists for any of the 15 movies, under any archive |
| Work | 98 statements (of 300), 4,988 rows reserved (of 6,000), 850 pointer rows over both discoveries; 99 requests, 4,906 rows read as reported by D1, **0 rows written** |
| Digests | read set `cdefe9a5fb45a08d876f185dcd4822fdb54aa9accea638c4c37319caec6048ec`; markers `535ce50c…`, documents `57c92833…`, claims `0e556edd…`, owner `e55b5c7a…`, views `bb153365…`, witness `4f53cda1…`, pointers `9464a0b3…`; candidate digest of the empty cohort `e3b0c442…` |

`unknown / witness_scope_missing` for all 15 means exactly this: every planner verdict is a `pass`, and the witness gate could not conclude without a valid scope. The total of `rows_read` (4,906 over 99 requests, smaller than one pass over the 4,513-row projection) shows no scan of `ratings_view`.

## What this does and does not establish

- **Established (state of 08:57 UTC):** the historical pointer cohort is 15 keys on 15 distinct Films, none with an unresolved owner; the unchanged planner passes all 15 on the captured read set; no admission row exists for these movies.
- **Not established:** eligibility. `eligible_in_scope` needs a planner `pass` plus a negative witness inside a stated, valid scope; a promotion needs a fresh re-proof at write time and its own owner GO. The residual limits of the AIR-652 witness remain: it is current state, so a deleted admission row or an inferred link that never had one is not seen.
- **Indexes and blockers.** The 0055 index (applied 08:35 UTC) and the 0040 index (applied in the AIR-603 window) were verified by separate independent readbacks, not by this run. They are not unresolved blockers on this target. The planner remains unbounded on a live database and was evaluated only on the private snapshot.
- **The operator.** The existing `letterboxd_claim_backfill` operator derives only published-programme candidates and caps a call at 12 pairs, so its pins do not authorize this historical cohort; it was not used.

## Next

A fresh bounded capture with the corrected tool and a proven witness scope (a named archive digest, or the explicit conservative all-archives mode, which treats any admission of the movie as blocking or unknown), then, only for a proven cohort, an executable plan on the existing ADR 0184 writer with a full re-proof at write time and a separate owner GO; zero eligible is no operation.

## Second capture, with the corrected tool and the all-archives witness (28 Nov 2026 10:31:40-10:32:09 UTC)

Run from `main` `b545b4d` (the corrected tool of PR #1078, delivered: post-merge CI/CD run 46135186644, the three test jobs and `Deploy to Cloudflare` success at 10:30 UTC), read-only, with `--witness-all-archives` and a fresh private output file outside the repository (mode 600). The two required indexes were verified from `sqlite_master` before any other read, so no index is listed as a blocker; the two standing limitations (the unbounded planner, evaluated only on the private snapshot; the witness is current state) are reported.

| Fact | Value |
| --- | --- |
| Decision | `complete`; the read set did not move between the two passes |
| Scope | `all_archives` (the witness set is every admission of the movie across all Films and archives; the same lid and movie blocks; an admission under another lid stays `unknown`) |
| Classes | `eligible_in_scope / planner_pass_and_negative_witness_all_archives` **15 of 15**; ineligible 0; unknown 0 |
| Cohort | 15 keys on 15 distinct Films (`bridge_resolved` 15, unresolved owners 0); bridge-only 4, dual 11, differing 5; 410 pointer keys excluded as already claimed |
| Witness | no `film_rated_admission` row for any of the 15 movies (the section digest is the digest of the empty list) |
| Work | 99 statements (of 300), 4,991 rows reserved (of 6,000), 850 pointer rows over both discoveries; 100 requests, 5,540 rows read as reported by D1, **0 rows written** |
| Digests | read set `052beb7dc02fa7e91e71c41e6d8ee4982b459f6ba0f8eccdc487bc99044610d5`; candidate digest of the 15 sorted `lid:tmdb` lines `8e49a99594ce9cf5740304272bd80fb4f6eb5a8b9968ec02d73340c9bb993653`; sections: markers `ce623a64…`, documents `e1eaa729…`, claims `0e556edd…`, owner `e55b5c7a…`, views `bb153365…`, witness `4f53cda1…`, pointers `9464a0b3…` |

Against the 08:57 capture the claims, owner, views and witness digests are the same; the markers, documents and pointers digests differ because the stores moved naturally in between (the Ratings generation and documents after the 09:30 UTC Sync slot; the prediction pointers). That is movement between two runs, not inside one; it means nothing of either snapshot can be used by a writer without a fresh proof at write time.

**What this still is not.** `eligible_in_scope` is a planner `pass` plus the absence of any admission row of the movie in the current state; a deleted admission row and an inferred link that never had one are not seen. It is not production eligibility and not a GO, and the allowlist exists only in the private file. The published-programme backfill operator does not cover this cohort; the historical operator (`scripts/letterboxd-claim-historical-production.mjs`, [runbook](../../runbooks/letterboxd-claim-backfill.md#historical-cohort-operator-for-the-air-653-pointer-keys-dormant-its-apply-needs-its-own-owner-l3-go)) re-proves every pair at write time and needs its own owner L3 GO.

## Third capture and operator dry runs (28 Nov 2026 15:15-15:16 UTC)

Run from `main` `a8ac188` after the delivery of the dormant operator ([PR #1085](https://github.com/vladimino/iptv-watchlist/pull/1085), post-merge CI/CD run 46153035343 success), under the owner's operation-specific GO for a read-only capture and dry runs. Read-only, between the 09:30 and the 15:30 UTC Ratings Sync slots (the last slot closed 09:35 UTC); no apply, no flag, Task, lease or Workflow was touched, and the private files stay outside the repository (mode 600).

| Fact | Value |
| --- | --- |
| Capture | `--witness-all-archives`, decision `complete`; `eligible_in_scope` **15 of 15** (witness scope `all_archives`); 15 distinct Films, bridge-only 4, dual 11, differing 5, unresolved owners 0; 410 pointer keys excluded as already claimed |
| Capture work | 99 statements, 4,991 rows reserved, 850 pointer rows; 100 requests, 5,540 rows read as reported by D1, **0 rows written** |
| Capture digests | candidate digest of the 15 sorted `lid:tmdb` lines `8e49a99594ce9cf5740304272bd80fb4f6eb5a8b9968ec02d73340c9bb993653` (unchanged since the second capture); read set `b73e890b545bab3e816076be5aa7bbcee38032cf8c344765d7e5a6aa076cf633`; witness section `4f53cda1…` (the empty list) |
| Operator dry runs | the writer cap is 12 pairs per run, so the private list was split in two sorted runs: **run A 12 pairs, run B 3 pairs**; both `decision: eligible`, `would_write` 12 and 3, no refusal, no unknown, no prior unresolved receipt |
| Pins (identical in both runs) | Film/Person generation 2 (`open`), Ratings generation 4757 (`d1`/`open`), schema version 55, owner-review generation 1 (`d1`, writes `open`) |
| Run A | count 12, digest `1373621e6009cd04a450b89968345d0e712806245c12f4473e95ed7b3345f22d`; 72 read attempts, 73 requests, 3,342 rows read by D1, 0 written |
| Run B | count 3, digest `133a6a65f00bb1a3e2a0d01a158de8133df042088fd338d0e9d6484eac876b9c`; 50 read attempts, 51 requests, 2,308 rows read by D1, 0 written |

**What this is and is not.** A dry run is eligibility evidence for the exact lists at this moment, not a GO and not an apply. The pins above are valid only while the Ratings generation and the other markers do not move: every natural Ratings write (the 15:30 UTC slot among them) moves the Ratings generation, so an apply needs a fresh dry run in its own window and the owner's separate L3 GO on exactly those seven pins and the plan. The operator's reported byte limit is a worst-case envelope (serialized worst case per row and document), not a measure of the data read. The pair lists are private; nothing here names a lid, movie or Film.

## Apply of the two packages (28 Nov 2026 15:44-15:52 UTC)

Under the owner's L3 GO on two exact packages (staged plan with holdpoints; the Controller's technical acceptance of the plan precedes it), after the natural Ratings Sync slot of 15:30 UTC had closed (15:32 UTC) and before the next one (21:30 UTC). Operator: `main` `96d0cf7`, `scripts/letterboxd-claim-historical-production.mjs` blob `aa3ca9d11e876041e98e70592823a206760fb5b2`, the approved one. The packages are the private lists A (12 pairs) and B (3 pairs); no identifier appears here.

| Step | Result |
| --- | --- |
| Before-image | a private scoped before-image of all 15 Films was taken before the first write (15 of 15 with exactly one owner, 0 existing `letterboxd` claims) |
| Fresh proof A | dry run `eligible`; pins Film/Person 2, Ratings 4781, schema 55, owner-review 1 / `open`, count 12, digest `1373621e6009cd04a450b89968345d0e712806245c12f4473e95ed7b3345f22d`, all equal to the approved ones |
| Apply A | request id `air653-hist-a-20261128`; `complete`; 12 written, 12 verified by the operator's strict readback (claim, applied receipt, reader, reproof), 12 receipts created, markers held, per-target effects exact; write state `committed`; 1,729 requests, 176,992 rows read, 552 rows written (index writes included) |
| Independent check after A | a separate scoped read (not the operator): 12 new trusted `letterboxd` claims, 12 `applied` receipts of origin `letterboxd_claim`, Film revision plus one each, aliases, projection rows, Started marks and Film rows unchanged; the 3 Films of B untouched |
| Fresh proof B | dry run `eligible`, the same pins, count 3, digest `133a6a65f00bb1a3e2a0d01a158de8133df042088fd338d0e9d6484eac876b9c` |
| Apply B | request id `air653-hist-b-20261128`; `complete`; 3 written, 3 verified, 3 receipts; `committed`; 474 requests, 46,691 rows read, 138 rows written |
| Final check | the same scoped read over all 15 Films: exactly one new claim, one applied receipt and one revision step per Film, nothing else changed; a repeated dry run says `already_current` for 12 of 12 and 3 of 3; the Ratings generation did not move during the work |

No retry, re-pin, rollback, flag, Scheduled Task, lease or schedule change happened. Compensation, if ever needed, is case-specific under ADR 0192 on the owner's separate decision, from the private before-image; a code revert changes no data. What this does not establish: the downstream use of the claims (the prediction-key reconstruction and the bridge evidence rows) is another card; the claims carry no page-check root, as the runbook states.
