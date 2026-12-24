# AIR-1074: Notification Center activation and silent baseline — 24 December 2026

[AIR-1074](https://trello.com/c/VtwPGz34) · [ADR 0291](../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md) · [feature flags](../reference/feature-flags.md)

**Outcome: activated, the first pass was a silent baseline.** Times are UTC.

## Operation

| Item | Value |
| --- | --- |
| Authority | Product Owner GO for the activation, 24 December, in the Controller chat |
| Change | Worker `iptv` plain-text variable `NOTIFICATIONS=on`, set 16:33:06 |
| Version | `ef6ce67d` to `0ce4e477`; the only differing binding is `NOTIFICATIONS`, same script |
| Readback | `feature_flags`: `set`, effective `on` |
| Rollback | Remove the variable; written rows stay |

## Baseline, 17:00 hourly invocation

| Check | Result |
| --- | --- |
| `notification_pass` log | `outcome` `ok`, `mode` `baseline`, `window` `ok`, 7,360 Films, 7,360 episodes, 0 Films with reasons, 1 batch, 6,979 ms |
| D1 | `baseline_at` = `last_success_at` = 17:00:41.625; `notification` 0 rows, `notification_reason` 0 rows |
| Invocation | `ok`, CPU 1,208 ms, wall 38,081 ms |
| `exceededMemory`, `exceededCpu` | none in the logs from 16:59 to the read at 17:08 |

One invocation does not establish a memory margin ([measurement](air-1071-notification-pass-measurement-2026-12-24.md)).

## Not yet observed

A natural notification, the Product Owner's acceptance of one, and the decision on removing the flag.
