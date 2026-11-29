# AIR-712: offline census operator and fixture measurement (2026-11-29 UTC)

Offline only: a SQLite D1 stand-in, no production read or write. The operator is `scripts/prediction-alias-census.mjs` with test `tests/prediction-alias-census.mjs`. It is independent of the AIR-712 queue change and of ADR 0229, and uses only accepted readers (`FilmPersonAuthority.readAuthority`, `PredictionD1.openQueue`) plus its own constant statements. Running it against production is a separate Read GO; this page grants none.

## Population and questions

Population: current catalogue movies (`discovery_admission`), current Watchlist members, every key holding a pointer, fingerprint or lineage row, and every queue pending or retry key. Films outside these sources are not counted. Per Film (grouped by trusted claim owner) it reports authorized spellings (one, two, more), holder spellings (none, one, several), Films already holding a second pointer (same, different or missing stored hash), a single holder with another spelling queued, retry-only keys, lineage-only and fingerprint-only keys, and, from one bounded read of the ratings link index walked once: seeds all present, some absent, none present, and candidates unresolved, settled elsewhere or none (cross-tabulated with the holder class).

## What it does not prove (stated in the output)

Identity is raw trusted-claims-known, not the accepted G1 resolver (a retired movie claim is counted, not removed). Fact records are not read and redirect hops are not followed, so no count is a verified-complete absence; an unreadable, absent, mixed, malformed or over-cap link index makes every seed and candidate count unknown. Currentness, body content (stored hash equality is not equivalent lineage) and recorded duplicate work are unknown.

## Read safety

- Exact statement allowlist at the transport boundary: own constants by exact text, the two accepted readers by SHA-256 of their statement text (the test records the real set); one SELECT per request; no write or batch of non-reads.
- Budgets (defaults 300 statements, 400,000 rows, 96 MiB, 180 s wall, 20 s per request), hard stop before the next request, no retries, keyset non-progress stop.
- `restQuery` accepts exactly one successful result with a `results` array and explicit `changed_db:false`, `rows_written:0` and numeric `rows_read`; errors carry no SQL, parameter or credential.
- Target database, script SHA-256 and absolute output path are pinned before the first read; the output must be outside the repository, never overwritten and never a link. Markers (Film/Person open, prediction d1, ratings d1 open) are read before and after; a moved marker makes the cut inconclusive. Output holds aggregate counts, basis tokens and cost only, no ids.

## Fixture measurement

Reproduce with the generator described by the test world (12,000 admitted Films, 6,300 pointers, 300 Films with two pointers, 4,000 pending keys, 240 retry keys, a link index of about 21,000 entries with absent seeds and candidates): 132 statements, 54,641 rows read and returned, peak 2,000 rows and about 0.5 MB per statement, about 4.3 MB total, 12.5 s on the local stand-in. These are fixture measurements, not production forecasts or thresholds; production cost comes from the approved read, and a budget stop is a documented continuation point, not a failure to retry.
