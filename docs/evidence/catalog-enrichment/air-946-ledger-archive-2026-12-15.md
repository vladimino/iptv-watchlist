# AIR-946 O4a — resolver ledger archive counts — 15 Dec 2026

Offline. The D1 Insights fingerprint (14 Dec 00–24 UTC, 209 executions, 42,362,837 rows_read, 0 writes) is the correlated archive count in `ledgerArchive`. It is a sampled fingerprint, not a billed-read total and not a saving until a later natural window.

The paged resolver preflight asks for a descriptor. `resolvePagedDiscoveryChunk` uses `programmeRunId` and `itemCount`. It does not read `archiveOnlyRows`, `unreferencedRows` or `segmentRows`. Scoring and the score preview use the programme and the candidate, not those counts. Status still reads them through `streamActiveLedger` and keeps the exact row counts, including unknown R2 archive proof.

`readLedger` skips the three archive statements only when the caller passes `archiveCounts:false`. The resolver preflight is that caller. A default descriptor, a whole-document read and the status walk still run the counts. A skipped answer is `archive:null`, not a zero.

`tests/discovery-ledger-archive-optout.mjs` runs `resolveDiscoveryChunk` through the Worker `loadJSON` on migration `0011`: one active row, one archive copy of that key, one archive-only row, one unreferenced row and one archive segment. The chunk issued none of the three archive statements. Its result stayed paged with `itemCount` 1, `programmeRunId` `run-opt` and `selectAfter` `obs-1`. The default descriptor and `streamActiveLedger` both returned `archiveOnlyRows` 1, `unreferencedRows` 1, `segmentRows` 1. The census and wide resolver stubs forward options the way production `loadJSON` does.
