# AIR-948 CI-2: long producer walks, ancestry scale and the R2 prove child

15 Dec 2026. Offline. No production read or write. Built on `b1c03ac7`.

| File | Core keeps | Nightly runs |
| --- | --- | --- |
| `canonical-producer-stage3-matrix.mjs` | One ordinary completion, plus one seeded streak whose second epoch hands off: attempts return to 0, the streak closes and `recovered` is logged before that successor runs. The uncredited ladder, a persisted Retry-After and the notice cases stay | A walk past 70 epochs (`limitCalls: 1800`, including `identity_restarts = 0`) and the narrow-limit credit-reset hand-off (`limitCalls: 1850`, more than three instances) |
| `film-aggregate.mjs` | Ancestry VM steps at 64 and 128 children, a chain of 20 against a chain of 40 that is typed `bounded` | Stars of 1,000 and 20,000, 1,500 grandchildren per child, a 3,000-long chain, and the bounded status of those three |
| `film-search-r2-harness.mjs` | `classes`, `plan`, `run`, caps, pacing and the catalog oracle | The `prove` child and its lifecycle assertions |

Nightly, `IPTV_TEST_SUITE=non-functional`, all exited 0 on 15 Dec 2026 (UTC):

- `canonical-producer-stage3-matrix.mjs` 13:14:59–13:15:23
- `film-aggregate.mjs` 13:15:23–13:15:53
- `film-search-r2-harness.mjs` 13:15:53–13:16:37

Not in this slice: the other CI-2 files still named on the card, generation stage, #1574, CI-3 and CI-4.
