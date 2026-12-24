# AIR-1101: original title G2 residual, offline package and production dry run

Date: 24 Dec 2026 (UTC). SELECT-only production reads of D1 `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`); no write, no TMDB request, no flag, Task, lease or retry change. Operator SHA-256 of the dry run `a9d6271778b60e9bb065452a6af0a0f5d02c1b29a725ee6b2c6726025de1c408` (the resume cursor was corrected after review; current SHA-256 `fea8a8ac76abed192f521db28b2c055b2ab82dd39770f070aebbf7b4687309ae`); runbook: [original title re-read](../../runbooks/original-title-g2-rearm.md).

## Dry run

| Measure | Value |
| --- | --- |
| Films with a terminal `core`/`tmdb` row | 16,061 |
| `already_attested` | 10,502 |
| Eligible (residual) | 5,559 |
| of which Cyrillic original title | 2,380 |
| of which no terminal core of another source | 5,100 |
| of which legacy rank-only `titleSource=tmdb` / blank title | 0 / 0 |
| Armed by this operator, outstanding | 0 |

No other exclusion occurred. Universal enrichment is on. Films whose `core`/`tmdb` row is not terminal are outside the population (at capture: 2 `due`, 3 `deferred_repair`).

## Offline fixtures

`tests/original-title-g2-rearm.mjs`: predicate and exclusions; dry run writes nothing; apply arms once; the real drain makes one TMDB request and no Letterboxd or Wikidata request, attests the title and leaves credits, localization and the other core source untouched; a rerun selects nothing; withdraw.

This is not the after-run readback. Acceptance of AIR-1101 needs the owner GO, the run and a dated before/after.
