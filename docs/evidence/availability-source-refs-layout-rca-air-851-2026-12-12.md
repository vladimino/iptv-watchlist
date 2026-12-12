# AIR-851 — why natural EPG stages carried no typed references (RCA, 12 Dec 2026)

Read-only evidence (SELECT-only on D1 `iptv`, `rows_written=0`; Workers Logs). No payloads or film ids recorded. Times UTC.

## Observation
Three natural post-activation stages (created 08.12, 09.12, 11.12) were sealed reference-less. For `55ec8bd5…` (11.12 16:02:34Z): 1665 show rows, all film ids alphanumeric, `source_lid`/`source_tmdb` NULL in every row; stage `published`, `claim_generation=1`.

## Eliminated
- Setting/columns: the Workflow env carries the setting (`this.env`), the probe returned 2 before and after.
- Resume: Workers Logs show a single `seal_publish_pointer` attempt (2.6 s) for the run, so the claim was created by that call.
- Reference derivation: ids alphanumeric, so `memberSourceRefs` would have produced `sourceLid` for every row.

## Proven mechanism
`pack` fills each chunk to `CHUNK_BYTES` (1,000,000) with the legacy statements; `layoutFits` then re-measures the wider statements on the same boundaries and refuses references for the whole stage if any chunk exceeds the cap. Stage 55ec8bd5 chunk 2 held 545 shows and 13 documents: legacy 2048 + 545×199 + 94,458 parameter bytes + 13×137 + 780,806 = 987,548 B; extended (+27 SQL bytes and the two values per show) ≈ 1,011,500 B > cap. Documents are split in 60 kB parts, so the shows/documents boundary chunk has an arbitrary slack and falls on the wrong side often.

## Fix
`pack` reserves `SHOW_REFS_RESERVE_BYTES` per show row regardless of the setting (boundaries stay mode-independent); fallback now has a bounded reason (`refsReason`, log `epg_source_refs_fallback`). Regression: `tests/availability-source-refs.mjs` F8/F9 (byte-cap sweep fails before the fix at cap 5850, passes after; oversized unit and missing columns named).

## Not proven / pending
Natural acceptance (A1–A6) on the first qualifying EPG run after deploy; no forced run.
