# AIR-622 E3b: family (b) candidate dry run, 29 Nov 2026

**Capture:** 29 Nov 2026, `cohortAt` `2026-11-29T20:17:03.286Z` (`listedAt` the same instant: the end of the first listing, not earlier than the D1 acquisition). One owner Read GO in this executor session, run id `family-b-20261129T2017Z`, `scripts/identity-evidence-family-b-dry-run.mjs` from clean `main` `002cd53d3f3db2432ab0d194c1cb774662a35d27`. The script file is unchanged from the reviewed copy (SHA-256 `1896255d70549ab05990d23e893822489c43ef9a8d8de0ce42666911f97531e2`). No `--accept-r2-residual`, no retry, no write. The raw capture and the manifest file stay private outside the repository (mode 600). The 28 Nov capture and the incoherent 18:14 UTC capture were not used.

**Wall time.** From `listedAt` to capture `generatedAt` `2026-11-29T20:20:36.166Z` is 212.880 seconds. That interval starts when the first listing has already finished, so it does not include the first listing. Here the first listing and the D1 acquisition clock landed on the same millisecond and the prefix held no objects.

## Verdict

**`manifest_candidate`**, exit code 0. SHA-256 `1a1d84ef72db28d3c4dfb4da661f1ccaa2638b527e05d16eb502c553f1e5069a`. Kind `family_b_import_manifest`. 17,743 sources, 17,743 rows, 355 chunks. This digest is for the owner's decision. It is not an import GO.

`coverage.complete` is true. Unresolved 0. Conflicts 0. Blocking exclusions 0. The 53 exclusions are redundant (`redundantExcluded` 53, `duplicates` 53): each excluded record's rows are covered by a retained record of the same identity. R2 residual 0. Late arrivals 0 history, 0 intents, 0 R2, for the captured sources only.

## Pins immediately before the acquisition

Read at 20:16:48–20:16:55 UTC. Worker `iptv` version `5ac40c3e-c1e2-4b75-b2cd-0e63859814bb` at 100% since `2026-11-29T20:08:36.199459Z`. Schema 56. Fence `ready`, `pinsOk` and `gate` true, witness rows 0, `missing` and `altered` empty.

Discovery authority `d1` / `open`, generation 353148 before the preflight and the same generation before and after the paged reads. Transfer `committed`. Programme run matches the published run. Workflow series 26 `stopped` / `backlog_empty` (updated `2026-11-29T19:25:46.039Z`). Continuation `paused` / `chunk_budget`, `remainingChunks` 0, same programme, hop present. Status of that hop: remaining, cheap remaining, deferred and waiting-retry all 0, no error, finished `2026-11-29T19:25:41.906Z`. Discovery lease not live (`expires_at` 0). Projector window `idle`. EPG priority `clear`. EPG orchestration mode `cloudflare`, control phase `done`, `nextWakeAt` null, `doneAt` `2026-11-29T16:03:20.687Z`, run key `2026-11-29`. The EPG step lease was not live. `cohortAt` is after the H3 bound `2026-11-29T17:26:27.522Z`.

| Writer | State | Generation | Coverage from | History |
| --- | --- | --- | --- | --- |
| `discovery_decision` | `on` | 2 | `2026-11-29T17:23:48.887Z` | seq 1 `activate` `off`→`pending` `17:20:39.514Z`; seq 2 `drain_complete` `pending`→`on` `17:23:48.887Z` |
| `discovery_owner` | `on` | 2 | `2026-11-29T17:26:22.560Z` | seq 3 `activate` `off`→`pending` `17:24:53.846Z`; seq 4 `drain_complete` `pending`→`on` `17:26:22.560Z` |
| `claim_alias_bridge` | `on` | 2 | `2026-11-29T19:01:59.853Z` | seq 5 `activate`; seq 6 `drain_complete`. Not a family (b) writer. This run did not change it. |

## Acquisition

| Item | Observation |
| --- | --- |
| D1 | 505 requests, 445,749 `rows_read`, `rows_written` 0. Generation 353148 before and after |
| R2 | two identical listings of `admin/actions/discovery_identity_correct/v1/`; 0 objects, 0 GET, 0 HEAD |
| Sizes | history 193,980; current decisions 54,752; owner intents 2; R2 objects 0 |

## Dispositions

| Source | Disposition | Rows |
| --- | --- | --- |
| history | mapped | 17,794 |
| history | no row: `not_verified` | 174,144 |
| history | no row: `no_identity_source` | 1,866 |
| history | no row: `non_identity_writer` | 174 |
| history | owner history | 2 |
| current decisions | history present | 54,752 |
| owner intents | mapped | 2 |
| R2 | none | 0 |

Rows mapped 17,796. Unknown time 0. `unknownWriters` empty. b1 pairs 12,639. b2 `known_epg_alias` 5,091, `known_alias_year_runtime` 11. b3 pairs 1,866. b4 actions 2, both linked, 0 unknown order or time. b5 eligible 0. b7: 91,629 observations, 31,846 confirmed TMDB ids, 13,368 admissions.

Import still needs a separate owner decision that names this digest and an L3 GO. This run does not authorize it.
