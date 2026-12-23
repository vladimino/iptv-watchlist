# AIR-1028: measurement gate and comparison for live programme Health

23 December 2026 (UTC). Gate of [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) section 7 and the card's acceptance. Baseline: `main` at `98fe4b57`.

## Cost over production facts, read only

`node build.mjs && D1_DATABASE_ID=… node scripts/air-1028-health-compare.mjs <baseline dist/server/index.js>`: the health route of both built bundles over the production D1 database through the REST API, with a guard that refuses anything but `SELECT` and `WITH … SELECT`; rows written: 0. No R2 object was read: the profile, whose body lives in R2, was one synthetic object, the same for both builds, and every other object was absent. `rows_read` is the provider's own count.

| `GET /api/admin/health` | Statements | Rows read |
| --- | --- | --- |
| Baseline | 125 | 900,658 |
| This change | 144 | 89,070 |

Under both limits (200 statements, 100,000 rows). The margin to 100,000 rows is about 11,000; the poster coverage reads the whole catalogue (about 16,000 Films at the time) and grows with it.

## Time on a local workerd D1

`node build.mjs && node scripts/air-1028-health-workerd.mjs <baseline dist/server/index.js>`. Offline, synthetic, production-shaped: 390 programme members, 15,994 Films (about 695 without a poster), 241,102 Persons. The view index, profile and computed diagnostics are replaced by one empty stand-in in both builds. 15 alternating requests each, median (minimum to maximum). Not production time; Worker startup excluded.

| Build | Statements | Rows read | Time |
| --- | --- | --- | --- |
| Baseline | 47 | 203,004 | 548 ms (485 to 823) |
| This change | 66 | 66,089 | 490 ms (406 to 588) |

Not above the baseline.

## Groups compared with the previous answer

Same production run, same minute, 390 Films in both (issues / affected):

| Group | Baseline | This change |
| --- | --- | --- |
| `metadata` / `metadata_missing` | 23 | none |
| `metadata` / `metadata_stale` | 367 | none |
| `metadata` / `metadata_partial` | none | 8 |
| `metadata` / `metadata_age_unknown` | none | 1 (subsystem) |

Every subsystem status and every other group (prediction, prediction queue, fingerprint, poster, archive) is the same. The fingerprint and prediction verdicts were derived from the synthetic profile, so only their equality means anything.

Explanation of the differences:

- `metadata_stale` is gone and `metadata_age_unknown` appears: D1 holds no retrieval time (ADR 0273 section 5). The subsystem stays `attention`.
- The 23 Films reported as having no metadata have a `film_metadata` row with a synopsis and genres, and `people_version` is empty on them. 15 of them have canonical credits, so they are complete; 8 have none, so they are `partial`. The programme document had no load time for them.
- No group of the `metadata` subsystem is a warning in this data any more: its worst severity goes from warning to info.

A `needs_attention` enrichment state is reported as failed metadata (`terminal_without_resolution`), which the programme document could not say; production had none among the programme Films.
