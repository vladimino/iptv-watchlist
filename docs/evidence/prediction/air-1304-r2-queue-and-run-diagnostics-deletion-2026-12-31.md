# AIR-1304: deletion of the retired prediction queue object and run diagnostics (31 December 2026)

**Owner decision (31 December 2026):** delete the retired objects from the R2 bucket `iptv` **without a copy**. The deletion cannot be undone.

## Deleted

| Scope | Objects | Bytes |
| --- | --- | --- |
| `enrichment/prediction-queue.json` | 1 | 1,529,603 |
| all objects under `enrichment/run-diagnostics/` | 1,615 | 1,832,652 |

SHA-256 of the sorted `key<TAB>size` lines of the run-diagnostics objects: `74e1d815a54706d3301a5577d4f2801a76aa7d1b3dce088eceb93b92904f7118`, equal to the earlier inventory. The deletion, the sizes and the digest were recorded by the session that carried out the operation.

## Readback

A list of both prefixes after the deletion returned 0 objects. A second read-only list at 10:18 UTC on 31 December 2026 also returned 0 objects for both.

## Not covered

The D1 table `prediction_queue` is separate: it is dropped by migration 0124, which needs its own apply approval. Other retired R2 families (for example the mutable prediction mirrors of AIR-893) were not touched by this operation. Older documents and dated evidence that describe the objects as stored are history.
