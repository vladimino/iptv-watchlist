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
`pack` reserves per show row the exact widening of its extended statement (`showRefsReserve`: SQL delta + the row's own LID bytes + 12-digit TMDB), independent of the setting, so boundaries and chunk hashes are identical on and off and the bound holds for every accepted LID length (review P1.2; a flat 72 bytes failed the long-LID fixture). A stage that already exists keeps its layout: `chooseLayout` picks the layout whose count and stored chunk hashes match (review P1.1), read-only, true conflicts still refused. Fallback has a bounded reason (`refsReason`, log `epg_source_refs_fallback`).

## Regression
`tests/availability-source-refs.mjs` F8–F11 with the main writer before AIR-851 frozen as `tests/fixtures/published-epg-predecessor-air-851.mjs`: byte-cap sweep (fails before the fix), predecessor interrupted with zero/partial/validated stages then resumed by this writer on a changed-count, same-count/other-hash and identical layout, changed payload still a conflict, rollback direction (the predecessor resumes only when stored chunks equal its layout, otherwise it refuses with `published_epg_conflict` and does not delete or recreate the stage, so an in-flight rollback is not supported; supported rollback is a quiet writer window with zero loading/validated stages, verified twice; with no stage in flight the predecessor publishes the next run), valid 60-byte LIDs with 12-digit TMDB at 280 caps with identical hashes on/off.

## Not proven / pending
Natural acceptance (A1–A6) on the first qualifying EPG run after deploy; no forced run.
