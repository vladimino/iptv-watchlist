# Discovery archive head: production cutover and acceptance (24 and 25 December 2026)

Recorded for [AIR-1061](https://trello.com/c/8Y0eXUKI). The figures below are the Coordinator's verified production facts, transcribed when the retirement was delivered; they were not observed again from that change, which made no production read or write.

## Cutover, 24 December 2026, about 18:20 UTC

Owner-approved. Three steps of `discovery_archive_head_operator`, each after a dry run with no blockers: hold, tombstone, activate.

| Fact | Value |
| --- | --- |
| Baseline segments | 64 |
| Baseline items | 77695 |
| Baseline sha256 | `c8202bb83c219667eee9aff897b6d44ad37c9c8f48212a51d576edb03273c9fa` |
| Manifest | `422e475b-cb31-4ff1-92cb-a03cf0a79d00` |
| Head revision after activation | 1 |

## Acceptance, 25 December 2026, 17:30 UTC

| Check | Observed |
| --- | --- |
| Natural publication of 16:00 UTC | Passed: 64 segments, about 26.7 s |
| Head state | `d1` |
| Head revision | 2 |
| Head manifest | `b18ca11e-badd-44de-8174-cfbc5f936d8b` |
| `current.json` | Tombstone |
| `discovery_archive_integrity` log lines | None |

## Not observed

The behaviour of the head-aware code (AIR-1059) in state `r2`, meant to be unchanged from the previous writer, was never observed on a natural commit in production. It has offline proof only. AIR-1061 removes that arm, so no later observation is possible.
