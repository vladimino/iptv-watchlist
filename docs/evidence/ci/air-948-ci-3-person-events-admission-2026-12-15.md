# AIR-948 CI-3: Person O3, Events HTTP and TMDB-first, measured and retained

15 Dec 2026. Offline. No production read or write. Built on `608014c4`. Direct file times on one machine, not a CI critical path. No runtime, schema, authority, flag or Task change. No test file changed; only the classifier notes and this record.

Open pull requests on that main (#1606, #1568, #1228, #1226, #1225, #1219) do not touch these three files.

| File | Direct run, exit 0 | Where the time goes (CPU profile) | Decision |
| --- | --- | --- | --- |
| `events-d1-http-env.mjs` | 36 s | 29 s in `spawnSync` of the sqlite3 shell, one call per real bound statement | retain |
| `film-admission-tmdb-first.mjs` | 33 s | 29 s in `spawnSync` of sqlite3, about 30 private template copies with 90 to 160 statements each | retain |
| `canonical-person-o3-production.mjs` | 16 s | 8 s in-session sqlite, 4 s `spawnSync`; one reconciled world and retained artifact already exist | retain |

## Events HTTP

`world()` is `migratedD1(73)` plus the 0074 carrier plus the events switch. The first call costs 776 ms; each later call costs 31 ms on the process-local migration cache. 32 call sites, so setup is about 1 s of 36 s. Moving it saves nothing measurable. The rest is the contract: real HTTP to SQL binding, exact pin and preflight, predispatch cap and deadline, unknown write with no retry, partial accounting, terminal and sanitization cases, publisher and reaper. Nothing moves to nightly.

## TMDB-first

The file already builds one migration template and copies it per scenario. The profile shows time spread over the copies, each running its own unified commit, identity proof or absence, writer fence, Discovery call-site and replay statements. No full workload repeats. A second cache would add a mechanism without a saving.

## Person O3

Already one reconciled world plus a retained PASS artifact and private copies. The remaining 16 s is the real O2, V1 and O3 path, grounding, CAS, stale and substituted artifact, bounded envelope, races, refusals, rollback and consumer readiness.

## Before to after

All scenarios stay in core, unchanged. Nothing is moved, skipped or weakened. Hard caps and fences are untouched.

Not in this slice: the remaining CI-3 files by ranking and CI-4 (per-shard timing, weight rebalance, the 1622 marker cleanup).
