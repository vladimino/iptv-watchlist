# AIR-948 CI-2: heavy setup leaves the core path

15 Dec 2026. Offline. No production read or write. Built on delivered CI-1 `7e034f0d`.

The required suite still runs the contract. Scale, RSS and a real 10-second join run when `IPTV_TEST_SUITE=non-functional`.

| File | Core keeps | Nightly runs |
| --- | --- | --- |
| `availability-source-refs.mjs` | Cap ends 3 kB and 9 kB, the exact statement-size byte and the next `published_epg_show` refusal, resume and rollback, the 14-film layout at a 6 kB cap | The step-150 sweep, the 10-byte grid compared with the grid-rounded maximum, the 1,665-film payloads |
| `film-history-work.mjs` | Parity, caps, cursor, version and refusal | RSS child and the dense history |
| `film-prediction-selection.mjs` | Ranking, eligibility, keyset, plans, long rejection that is not the 2k/8k scale | VM steps at 2,000 and 8,000, the 6,000-Film research prefix, catalog-scale fills |
| `identity-work-archive-evidence.mjs` | Completeness, the 11,096-entry budget stop, a 40-code continuation one query under a full read, cursor, encoded byte boundary | 15,000-row noise and the repeated 11,096-entry continuation |
| `catalog-available-retention-contract.mjs` | Person fence, cast unavailable, resolved title, one paint, no write, on one film, without GC | |
| `catalog-available-retention.mjs` | | WeakRef lifetime under `--expose-gc` |
| `prediction-task-id.mjs`, `prediction-batch-start-keyed.mjs` | A logical clock that advances only when a wait fires. The keyed join publishes the manifest after one missing poll and does not renew the lease. A missing manifest is 10 polls and 10,000 ms of logical time. `JOIN_WAIT_MS` in `src/enrichment.js` stays 10 seconds | The same joins on the real clock |

Not in this slice: the remaining CI-2 files on the card, O3c #1574, CI-3 and CI-4.

Nightly, `IPTV_TEST_SUITE=non-functional`, all exited 0 on the test tree of `d6fa522e` (15 Dec 2026, UTC):

- `prediction-task-id.mjs` 12:04:46–12:05:00
- `prediction-batch-start-keyed.mjs` 12:05:00–12:05:17
- `film-history-work.mjs` 12:05:17–12:06:14 (RSS 42548 → 143068 kB)
- `catalog-available-retention.mjs` 12:06:14 (legacy held/released heap 15170128/11644024, scoped 15310672/12494384)
- `film-prediction-selection.mjs` 12:06:14–12:06:53
- `identity-work-archive-evidence.mjs` 12:06:53–12:07:38 (first code 446 queries, 5 splits; continuation 11096 codes, 3 requests)
- `availability-source-refs.mjs` 12:07:38–12:08:25
