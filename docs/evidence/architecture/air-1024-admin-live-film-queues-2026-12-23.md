# AIR-1024: measurement gate and comparison for the live Admin Film queues

23 December 2026 (UTC). Gate of [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) section 7 and the card's acceptance.

## Route cost on a local workerd D1

`node build.mjs && node scripts/air-1024-admin-live-routes-workerd.mjs <baseline dist/server/index.js>`, baseline built from `main` at `d3416c6e`. Offline, synthetic, production-shaped: 390 programme members (one director and 40 actors each, ten-actor programme copy), 15,994 Films, 241,102 Persons. The bundles run in a node context over the workerd binding, so time is not production time and excludes Worker startup. Cold snapshot on every request; median of three.

| Route | Baseline: statements / rows read / ms | This change: statements / rows read / ms |
| --- | --- | --- |
| Overview | 31 / 147,738 / 760 | 80 / 158,170 / 1,123 |
| Film queue page, `localization-missing` | 31 / 147,738 / 691 | 52 / 10,451 / 493 |
| Film queue page, empty queue | 31 / 147,738 / 667 | 52 / 10,451 / 522 |
| Film queue page, `metadata-failed` | not served | 52 / 10,451 / 560 |
| Film queue search | 31 / 147,738 / 658 | 53 / 10,453 / 420 |

Against the limits: every request is under 200 statements; a queue page reads under 20,000 rows and is not slower than the baseline. The new part of the overview (the live Film counts) is the difference, 10,432 rows and about 360 ms, under 100,000 rows and 1,000 ms. The whole overview stays slower than the baseline until S3, because it still loads the snapshot for the Person counts. The Film queue card is the unchanged canonical Film card route.

## Production, read only

`SELECT` only, through the D1 REST API with a guard that refuses anything else; no write.

- All programme Films read live: 390 members, all mapped, 50 statements, 16,131 rows read.
- "Today" is the baseline bundle's own snapshot projection over the same database at the same time.

| Queue | Today | Live | Left | Entered |
| --- | --- | --- | --- | --- |
| `localization-missing` | 23 | 6 | 17 | 0 |
| `localization-provisional` | 12 | 29 | 0 | 17 |
| `localization-conflict` | 0 | 0 | 0 | 0 |
| `identity-unresolved` | 23 | 6 | 21 | 4 |
| `metadata-missing` | 23 | 0 | 23 | 0 |
| `metadata-stale` (removed) | 367 | not shown | 367 | 0 |
| `metadata-failed`, `external-id-conflict` | 0 | 0 | 0 | 0 |

Read-only SQL over the same members: 390 Films; no `film_metadata` row: 0; no trusted TMDB claim: 6; a conflicting claim: 0; a `needs_attention` state: 0; no stored title value and no source candidate: 6. Each live count equals it.

Differences from today, all intended by ADR 0273 section 3:

- **Titles:** 17 Films the programme copy showed as missing a title have a canonical one (provisional).
- **Metadata:** all 23 that the programme copy showed without metadata have a `film_metadata` row.
- **Identity:** claims decide. 21 of today's unresolved have a trusted claim; 4 that the programme copy showed resolved have none.

`localization-conflict` follows [amendment 2](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md#amendment-2026-12-23-2-what-enters-the-localization-conflict-queue): 0 Films, as today.
