# AIR-1020: cost of the Person statistics reads (offline)

22 December 2026. Local D1 stand-in over the real migration chain, the synthetic world of `tests/person-page-route.mjs` (one Person with 60 Films, a three-show programme window). No production call.

| Read | Statements | Sequential round trips | Rows written |
| --- | --- | --- | --- |
| `GET /api/catalog/person/<id>/stats` | 28 | 20 | 0 |
| `GET /api/catalog/person/<id>/to-watch` | 30 | 23 | 0 |

Not measured: live latency, rows read, a Person with hundreds of Films (Personal is read in batches of 500, so statements do not grow below that), and the production-sized programme window, which [AIR-997](air-997-programme-window-one-batch-2026-12-22.md) measured at about 1 s offline. Both reads run beside the detail and filmography reads, which are unchanged.
