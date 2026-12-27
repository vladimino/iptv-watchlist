# AIR-1219: most of the Discovery re-checks came from shifted airing times (27 December 2026)

[AIR-1219](https://trello.com/c/zb66bKHy). Production read-only measurement, 27 December 2026 at about 16:35 UTC, supplied to the executor of the change; the executor had no production access and did not repeat it. No production write.

## Measured

Unresolved actionable observations of the current window: about 1203.

| Difference from the stored decision | Rows |
| --- | ---: |
| Only the airtimes segment of the evidence key | 1019 |
| of them terminal (5 or more attempts) | 823 |
| of them waiting on backoff | 81 |
| of them due anyway | 115 |
| New observation | 117 |
| Title, year or durations changed | 59 |
| Due, same evidence | 8 |

Among the verified decisions recorded since 23 December in the active ledger, none came after a terminal state. Successes after 1 to 4 misses exist.

## Code reading and offline reproduction

The zero after a terminal state has a mechanical explanation, so it is not evidence about how often TMDB gains a film late. Before TMDB the paged resolver writes the new evidence key onto the stored decision and keeps `terminalReason` (the budget fence). The detail gate then receives `terminal` with unchanged evidence and refuses to accept. On `main` at `0cc6893`, a local sqlite run with a stubbed TMDB that returned an exact match for a terminal row with shifted airings made one search request, no detail request, and left the row terminal. A reopened terminal row could be verified only by a known EPG alias or by the one-time description re-check (ADR 0316).

## Change

See the [amendment to ADR 0007](../../adr/0007-persistent-discovery-evidence.md#amendment-2026-12-27-airing-times-are-not-retry-evidence). Offline proof: `tests/discovery-airtime-retries.mjs`. Effect in production is not measured yet.
