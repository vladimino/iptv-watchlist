# AIR-1031: archive preview by programme members and claim links — parity and cost (2026-12-23)

Dated evidence for [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) slice S8 ([AIR-1031](https://trello.com/c/vSrTTnNw)). Baseline: `main` `280fb224` (after AIR-819). No production write. No real archive and no archive object was read.

## Production, read-only

The built preview handler of both builds ran over production D1 through the HTTP API with a guard that refuses anything but reads (`rows_written` 0), R2 stubbed as absent. The archive was synthetic: one watched and rated row per programme member (396) and 104 unknown films. Published run `4a9e9ac0-3f0a-436b-931b-af90156917b1`, EPG generation 547.

| Build | Statements | Rows read |
| --- | --- | --- |
| `main` | 115 | 833,872 |
| this slice | 93 | 25,995 |

- Match statuses, methods, reasons and the LID hypothesis are identical (396 accepted, 104 unmatched); title keys are identical.
- Four films change: `1IUo`, `3tCe`, `daU4`, `g97G`. They are mini-series: a trusted `tmdb_tv` claim and an untrusted movie `tmdb` claim, whose value the programme document still carries. `main` passes that value on, the Personal stage lookup answers `stage_a_identity_conflict` and the preview holds each as a conflict (4 conflicts, 392 compared). With claim links they have no movie id and are compared (0 conflicts, 396 compared). The Product Owner accepted this change on 2026-12-23 (ADR 0273 amendment 5).
- Both builds answered `consistency: drift` with `epg/published-generation.json`, so no chunk was confirmable. See the defect below.

## Cost gate, local workerd D1

`node scripts/air-1031-admin-archive-preview-workerd.mjs main=<main dist/server/index.js>` (synthetic, production-shaped; median of 5 cold requests; time is not production time).

| Build | Statements | Rows read | Time |
| --- | --- | --- | --- |
| `main` | 77 | 185,493 | 1,029 ms |
| this slice | 56 | 20,676 | 504 ms |

Section 7 gate (at most 200 statements, at most 100,000 rows, not slower than the baseline): **met**.

## Defect found and not changed here

With the published EPG authority in D1, the preview fences `epg/published-generation.json`, which the first pass never reads: the first version is missing and the second is the R2 answer, so every preview reports drift and no chunk can be confirmed. It is in `main` before this slice and this slice leaves it as it is, because removing it would open the confirmed apply.
