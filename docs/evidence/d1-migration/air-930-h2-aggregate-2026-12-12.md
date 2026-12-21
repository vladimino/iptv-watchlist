# AIR-930 H2 aggregate and bounded H3 execution proof (2026-12-12)

Aggregate evidence only: no film ids, keys, payloads or credentials. The private manifest, pin and authority files are held outside the repository.

## H2 read-only build (executable `0322c484`)

| Item | Value |
| --- | --- |
| Selected cohort | 1785 items: pass 1785, conflict 0, not_proved 0, already 0, excluded 0 |
| Basis | persisted_basis 1785 |
| Manifest digest | `e05a27b28e642a735a19c18c6fb08722c27d7dadf9869d59d9b124ff39efae70` |
| Rule digest | `f06354bcd11b5cc702953090c36b7351143260af6d7e432d307efba9c5e3ef58` |
| Freeze digest | `ecd699fcc2c58be815627ea23c34be60fc3fa77ec0d2d156fd8fef20e82689e1` |
| Authority | Film/Person generation 2, schema 73, owner-review generation 1, writes open |
| Transport | 25,006 requests, 70,093 rows read, 0 rows written, 8 retries (HTTP 429), about 2.5 h |

## Offline integrity of the preserved files

SHA256SUMS matched for all five bundle files; the bundle manifest digest equals the package value; the manifest digest recomputes; 1785 unique keys, pairs and owners; keys equal their derivation; dispositions equal items with the same key set; pins complete; authority and rule equal the manifest values; the source links ETag has a single value across all 1785 pins. The SELECT cache is not a transactional snapshot, so the per-item fence at write time stays mandatory.

## Defect found by the H3 envelope review

The first runner re-read every item on every invocation: at least 1785 x 149 = 265,965 reads before any write, far above the measured H2 workload and a drift risk. The runner now keeps a manifest-bound private progress record and reads only the confirmed prefix tail, the in-flight item and the current chunk.

## Synthetic proof (local SQLite stand-in, N = 300, 12 per invocation)

| Measure | Value |
| --- | --- |
| Invocations | 25, written 300 |
| Reads per invocation | min 832, max 836 (constant, not growing with progress) |
| Total reads | 20,896 (about 70 per written item) |
| Write statements | 10,800 (36 per item), 600 batches |
| Replay of a finished cohort | 8 reads |
| Final full-cohort readback | 1,200 reads (4 per item) |

Limit of the proof: a run at N = 1785 hits a size limit of the test stand-in (its JSON output for the large links document is truncated), not a product path. Cost is extrapolated linearly from the constant per-invocation figure: about 70 reads and 36 write statements per written item (about 190,000 statements for 1785) plus 7,140 readback reads. Offline scenarios also cover interrupted-before-checkpoint resume, mismatched or corrupt progress, drift mid-cohort, HTTP 429 as a terminal STOP, and offline executable rebase with equal items and pins.

The duration is an estimate from measured H2 latency (about 0.2 to 0.36 s per request, API limit near 4 requests per second), not an SLA.

## Controller review residuals (same PR)

A failed checkpoint save is now attributed to the exact in-flight item with non-overlapping accounting (including the last item and the resume); `verify` reports the unexamined suffix; an HTTP 429 or write uncertainty latched at the metered fetch ends the run after the current item is settled, proved offline through the real REST adapter path (429 on a committed claim batch, no next item started). Physical requests, not SQL statements, are the pacing unit.
