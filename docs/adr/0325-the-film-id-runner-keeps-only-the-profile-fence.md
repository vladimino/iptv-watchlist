# ADR 0325: The film.id runner keeps only the Taste Profile fence of the retired run checks

**Status:** Accepted
**Original decision date:** 2026-12-30 (selected: keep only the Taste Profile fence, refusing the whole hold or submit)
**Recorded at:** 2026-12-30
**Approval source:** [owner decision](https://github.com/vladimino/iptv-watchlist/pull/2555#issuecomment-8215904776)
**Related work:** AIR-892 (retirement of the legacy prediction runner); [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md)
**Supersedes:** in part: [ADR 0016](0016-run-diagnostic-provenance.md) (caller fault and server step diagnostics of prediction runs), [ADR 0122](0122-prediction-batch-runner-v2-dual-protocol.md) (the profile verdict of decision 9, and run diagnostics of decisions 1 and 12), [ADR 0136](0136-prediction-batch-manifest-size-and-spent-complete.md) (decision 3)
**Superseded by:** None

## Context

Accepted ADR 0016, 0122 and 0136 require four things of a prediction run. The `film_id` route (ADR 0245) has not implemented them since its cutover, except as described below. Three of them served the external ChatGPT Scheduled Tasks, which are switched off; [ADR 0318](0318-the-worker-computes-predictions-on-workers-ai.md) moves computation into the Worker.

The fourth protects money. A prediction computed against an old Taste Profile must not be committed as current, or it has to be computed again. On the `film_id` route hold and submit already refused most such cases through the run observation (`observation_moved`, detail `provider`), with two gaps: a publication between the start's profile read and its first observation was not seen, so the run committed under the old profile; and the Worker executor recorded the refusal as `storage_error`.

## Decision

1. **Profile fence at hold and submit.** While a run is running, `prediction_batch_hold` and `prediction_batch_submit` compare the active Taste Profile (hash and version) with the one pinned in the run manifest. A difference answers `409 {code: "profile_changed"}`: nothing is held or committed, and no failure or retry attempt is recorded. The next run is computed under the new profile. The run keeps one profile; it is not re-pinned.
2. **No per-film compatibility at submit.** This replaces only the Taste Profile part of ADR 0122 decision 9 on this route. Its `contract_changed` clause (a changed fingerprint or prediction contract) stays in force. For the profile, there are no `compatible` items written under a moved profile. Which stored predictions the new profile makes stale stays with the selection (ADR 0031, ADR 0035).
3. **The Worker executor** stops the portion with `profile_changed` and completes the run with that reason. It is not an interruption or a provider outage, so it adds no backoff.
4. **Dropped.**
   - Caller fault recording and server-observed step diagnostics of prediction runs (ADR 0016).
   - `409 manifest_not_spent` and the profile and contract drift fence at `prediction_complete` (ADR 0136 decision 3). A complete with selected films left unsettled ends `partial` with `selected_not_settled`; `manifest_spent` is accepted as an ordinary completion.
   - Run diagnostics history for these runs.

The rest of the superseded records stays in force. Fences at hold and submit other than the profile are not decided here.

## Limits of the fence

- The drain of held results at `prediction_batch_start` calls the runner's submit directly and does not pass this check. The runner re-pins each held row against the profile the start read, so a publication between that read and the commit is not seen there.
- A call whose response was lost and is replayed on a running run answers `409 profile_changed` after a publication, not the per-film replay. What the first call committed stays committed.
- The `staleProfile` and other counters of ADR 0122 decision 12 are not written on this route. Whether to add them is not decided here.

## Alternatives considered

- **Restore all four requirements.** Three of them have no remaining client.
- **Drop the profile fence too.** A publication during a run could commit predictions of the old profile, which are then paid for twice.
- **Per-film verdict of ADR 0122 decision 9.** It saves the model call of a film the profile change does not reach, at the price of a second compatibility path at submit. A publication during a run is rare and the loss is bounded by one group of films.
- **Re-pin the run to the new profile.** The submitted items were computed against the old one, so they would have to be judged per film anyway.

## Consequences

- A publication during a portion loses at most the rating calls of the group being computed; researched facts are stored and reused.
- A publication while one submit call is already committing is not seen by that call. It is the same outcome as a publication just after it.
- A new profile version with unchanged content also refuses.
- There is no stored record of where an external caller failed.

## Recovery and migration boundary

Code only: no migration, flag, Task or production write. Rollback is a code deploy. Stored runs and their diagnostics are unchanged.

## Evidence

- `tests/film-prediction-executor-lib.mjs`: publication while a portion is computed, publication between the start's profile read and first observation, and a hold after publication. With the fence disabled the second case commits both films under the old profile.

## Follow-ups

None.
