# AIR-894: Predictions current-state readback

31 December 2026, about 10:10 UTC. L0 reads only: the owner-only `feature_flags` read, the Cloudflare Workers deployments and versions lists of Worker `iptv`, and `SELECT` statements on D1 `iptv`. No write, run, flag, Task or lease change. These are values of that moment, not current state.

## Observed

| Fact | Value |
| --- | --- |
| `schema_contract.version` | 123 |
| `prediction_serving` | `key_scheme` `film_id`, `generation` 1, `new_commits` 1 |
| `prediction_domain_authority` | `mode` `d1`, `writes` `held` (the normal state after activation) |
| `prediction_aux_authority` | `mode` `d1` |
| `film_prediction_pointer` / `film_prediction_version` rows | 6335 / 6478 |
| Tables `prediction_current`, `prediction_history`, `prediction_queue` | still present |
| `PREDICTION_EXECUTOR` | absent, effective `off` |
| `PREDICTION_EXECUTOR_SCOPE` | set, `watchlist` |
| `PREDICTION_COLLECTION_BACKFILL` | absent, effective `off` |
| Worker versions listed | 45; the oldest uploaded 30 December 17:41:04 UTC; none uploaded before 30 December 17:18 UTC |

## Old Worker versions

The [card comment of 31 December on AIR-893](https://trello.com/c/AHfX2usq#comment-6b3620d7855d118908c7c195) records that, on the owner's decision, all 1973 versions of `iptv` uploaded before the merge of [PR 2598](https://github.com/vladimino/iptv-watchlist/pull/2598) (30 December 17:18 UTC) were deleted. The read above agrees: no listed version is older than that merge. The deletion itself and its count were not observed by this readback.

## Not verified

- The ChatGPT Scheduled Task registry is not readable from this session. That the prediction Tasks are switched off rests on the context of [ADR 0325](../../adr/0325-the-film-id-runner-keeps-only-the-profile-fence.md) and, for 24 November, on the [auxiliary cutover evidence](air-554-cutover-2026-11-24.md).
- No prediction run, route read or film export was exercised.
