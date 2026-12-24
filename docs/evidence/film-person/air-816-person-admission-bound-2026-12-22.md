# AIR-816: Person signal admission bounded to a share of a drain step (offline)

**Captured:** 22 Dec 2026, offline. No production read or write.

## Observation that motivated it

Reported from production on 22 Dec 2026, 19:24-19:36 UTC, after PR #1918 (not re-read for this record): 22 ticks, 9 Films, 8 Film units, 2,777 Person signals, 8 Person units, mean 1,245 statements, every stop `handover`, step budget `handoverAt` 1,500, about 800 Films waiting for first core metadata.

## Offline model

`tests/catalog-enrichment-person-admission-bound.mjs`: the real migration chain, the real drain at the Workflow step budget (`statements` 2,500, `handoverAt` 1,500), 1,500 Persons with a pending bootstrap admission, 80 due TMDB Films, injected TMDB answers. Four consecutive steps. The model has no universal flag, no published EPG and no network.

| Step | Before: Films / Film units / signals | After: Films / Film units / signals |
| --- | --- | --- |
| 1 | 1 / 0 / 98 | 1 / 4 / 61 |
| 2 | 1 / 4 / 127 | 2 / 8 / 59 |
| 3 | 1 / 4 / 146 | 3 / 12 / 57 |
| 4 | 1 / 4 / 146 | 3 / 12 / 57 |

The same model with no Person backlog runs 4 Films in a steady step. With no Film work, admission is not bounded. One consumed admission is 8 statements.

## Limits

- Production Films cost more or fewer statements than the fixture Films; no production throughput is claimed.
- The admission backlog drains more slowly while Films are due (about 60 instead of about 140 signals per step in this model).
- A step runs more loop iterations, so the per-iteration Person and Film reads repeat more often inside the same statement budget. `rows_read` was not measured.
- Natural acceptance after deployment is open.
