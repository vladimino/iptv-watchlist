# AIR-763: first live Canonical Person V1 PASS with PASS-only retention (12 Dec 2026)

**Scope.** Sanitized record of one production read-only `--verify` run under an exact owner GO, plus the local retained-artifact verification. Counts, digests and intervals only: no paths, rows or raw provider text. Times are UTC.

## Pins and inputs

| Item | Value |
|---|---|
| Commit / tree | `0322c4847e65557c9bdf814014223a1a5f0aabff` / `93d12f93103a25f4cfdca8052bd88e9f0154983f` |
| Operator SHA-256 (`scripts/canonical-person-v1-parity.mjs`) | `bef218359bc90eb46ec7691c82e8f35d4bbb1d27b07b5207520ecaa312b1ecde` |
| Schema | version 73, 91 of 91 objects match, migrations identity `f865acad…2ad4` |
| O2 input digests | baseline file `b44cdc09…2a52`, facts file `181ce790…3b03e`, baseline snapshot `788fd1b6…e1ea` |
| Mode | `--target iptv --verify --key-probes claims --witnesses-per-class 3 --report-file … --retain-pass-replica …`; no `--keep-replica`; one invocation, no retry |

**Preparation (local records).** A first attempt STOPPED before start (no run) because the approved private root and O2 state did not exist in the execution environment. After the owner's instruction to prepare it there, exactly the approved private layout was created (0700 directories, four non-overlapping locations, no substitution). The O2 state is a byte copy of the O2 files of the earlier approved V1 runs: the facts-file SHA-256 and the baseline snapshot digest equal those recorded in the 10 Dec 2026 V1 report. O2 was not repeated; no other run, diagnostic or live call happened between the STOP and the run.

## Result

Exit 0, `ok` true, `passed` true; eligibility: `v1Passed`, `parityPassed`, `groundingComplete` true, `readerUnserved` 0, `keyProbes` `claims`, `witnessesPerClass` 3. Run 18:59:58 to 20:02:11 (about 62 min): capture 19:00:26 to 19:03:42, first grounding 19:05:50 to 19:10:18, terminal fence 19:10:18.

- **Replay (offline, real S7 reader on the replica):** 93,638 holders, 94,476 key probes, 3,437,069 reader statements, 23,478,271 rows read.
- **Typed legacy and limits:** unshadowed keys 0, missing-for-shadowed 0, partial records/ids 0, unserved 0. Records 95,541, all shadowed, 0 missing. Claims: loss, regression, incomplete, ambiguous, unknown 0 (expected_dedup 2,037).
- **Production reads (measured, logical):** 1,857 statements, 1,621,893 rows read, 0 writes, 0 reader retries. Physical HTTP requests and transport retries below the binding were **not observed**; no physical figure is claimed.

## Causal reconciliation (actual)

| Phase | Round | Moved Persons | Moved Films | Arrivals | Repeated | Cumulative statements |
|---|---|---|---|---|---|---|
| After capture | 1 | 38 | 6 | 44 | 0 | 83 |
| | 2 | 9 | 1 | 9 | 1 | 167 |
| | 3 | 40 | 1 | 32 | 9 | 250 |
| | 4 | 0 | 2 | 1 | 1 | 314 |
| After grounding | 1 | 36 | 4 | 40 | 0 | 455 |
| | 2 | 7 | 1 | 7 | 1 | 538 |
| | 3 | 1 | 1 | 2 | 0 | 621 |
| | 4 | 2 | 1 | 2 | 1 | 704 |

Following spent 820 logical statements of a budget of 2,074 (704 over the eight rounds, the rest for confirmation reads); no budget stop. Round 2 of the capture phase replaced `person_redirect` whole (1 redirect appeared). Grounding: two live passes; pass 1 made 40 calls and 542 logical statements (12 `absent_table` HTTP 400 outcomes by design, 530 ok), pass 2 retained all 40 observations unchanged (0 statements); 1 re-grounding pass; 0 failures, 0 superseded failures.

## Terminal state

Terminal fence at 19:10:18: Person revision rows 48,675, Film revision rows 15,403; markers digest unchanged across all three fences (`0956c386…b6de`), so no authority or owner-marker movement. Person rows moved 48,574 → 48,633 → 48,675 and Film rows stayed 15,403 while the catalog kept changing. Per-table row counts of the replica equal the live counts of the converged fence (the runner's `reconcile_count_mismatch` gate did not fire). Terminal per-table rows: person 95,541; person_record 95,541; person_key_claim 94,476; film_person_credit 149,119; person_redirect 1,903; film 15,403. Snapshot digest `e7b83883…05c8`, membership digest `c542300d…9065`, Film proof `116e5804…02ab` (15,403 revision rows, 15,418 Films with projection). The converged state is a boundary after the last refresh reads, not a global snapshot.

## Witnesses

40 of 40 live observations, 0 failures, 0 mismatches; 12 holder and 4 key witnesses (singleton 9, merged 9, multi-page filmography 9, former id 9, native key 3, unknown key 1). Candidate pools: singleton 73,142, merged 1,874, multi-page filmography 11,940, former id 1,903, native key 94,476, unknown key 1. Missing shapes (no candidate): multi-page aliases, capped collection, bridge key, competing key. The former id `person:tmdb_director/15135` of the earlier `statement_limit` diagnosis was selected and its filmography call completed live in one page without error; the failure did not recur.

## Change of cohort against the dated estimate

The 9 Dec 2026 live estimate (see the runner evidence) counted 56,239 holders and 2,210 Person revision rows. This run compared 93,638 holders with 48,675 Person revision rows at the terminal fence (46,866 Persons without a row, treated as revision 0). The holder count grew by 37,399 (+66%) after the O2 reconciliation and ongoing admissions, so the earlier estimate and the 56,000-holder replay timing no longer describe the cohort. The measured replay at 93,638 holders ran inside the 62-minute window.

## Retention and local verification

Exactly one artifact was published (directory 0700; `manifest.json` and `replica.sqlite`, both 0400, no sidecar); the work directory was removed. `manifestBodySha256` `0febd4ad3ac8bb959b8def74ed92e63a161947cfb745106cfbac42e488f5c49f`, replica file SHA-256 `48abecb9c73a5ac3a6fa5a700029e3b3cfe0b99ef6f9eb8798aba614afc338d4` (175,525,888 bytes), `evidenceSha256` `80f5f16dc5f655e4834eca4b49ec3b59e8e97c6f692db921106bf9644a3a5582`, recorded by the Controller independently of the artifact.

A local `verifyRetained` with that external anchor, the approved operator SHA-256 and tree of the original run, and `currentCompatibility()` of the same pinned commit (contract `canonical-person-v1-retained-replica/1`, schema version 73, 17 extracted tables) returned success: directory and members' permissions, absence of extra members and sidecars, manifest body and file digests, the envelope and report anchored in both directions, hashed eligibility, terminal binding, schema and consumer pins all matched. The original was only read; no working copy, refresh or live read was made.

## Limits

Physical requests are unobserved. A PASS is parity of the reader against the replica plus 40 live witnesses, not a census. This record does not authorize O3, a refresh of the retained replica or any production operation; the artifact is deleted on O3 acceptance or abandonment.
