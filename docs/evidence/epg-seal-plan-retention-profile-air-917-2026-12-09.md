# EPG `seal_stage`: where the retained memory is (AIR-917, part B, profile)

Date: 9 December 2026 (UTC). Offline only: no Cloudflare, no production, no network, no production data. Follows the
[first slice](epg-seal-memory-first-slice-air-917-2026-12-09.md) (merged in #1426, -15.8% median simultaneous peak). Part B is **not complete**: the 25-30%
engineering target is not reached, and this record only attributes what is still held, so that the next measure is chosen on evidence.

## Method

`scripts/epg-path-a-feasibility.mjs measure` on the same synthetic fixture as the first slice (14k active items, about 99 MB archive, 1973 departures, 200 returns), tree
`origin/main` at `aff4270` (first slice included), Node v22, 128 MB old-space cap. Two additions to the harness, both measurement-only (`src/` is untouched):

- `AIR917_LIVE=1`: a forced GC at each Worker phase marker, then the LIVE heap and external memory there. It shows what is *retained*, as opposed to garbage the
  engine has not collected yet. It changes timing, so it is a profile and never the peak measurement.
- The caller's own reference to the scan is dropped after it is handed to the seal (`AIR917_KEEP_SCAN=1` restores the previous protocol). A local `scan` variable
  kept the 38 MiB array alive for the whole run, which the Worker's `epgSync` does not do.

Node heap + external is a proxy, not Cloudflare isolate accounting, and the file-backed bucket stand-in reads whole files into Buffers, so the external figures
overstate what R2 streaming holds.

## Peak (5 repeats each, exact 5/5, failed 0, OOM 0)

| Simultaneous heap+external, MiB (min / median / max) | Protocol | Total | Stage wall ms (median) |
| --- | --- | --- | --- |
| main, scan kept by the caller (previous protocol) | `AIR917_KEEP_SCAN=1` | 117.0 / 119.5 / 124.7 | 2742 |
| main, scan released by the caller | default | 117.2 / 124.5 / 126.1 | 2732 |

Releasing the caller's reference changes the plan span (median 83.3 -> 67.5 MiB) but **not the peak**: the two medians differ by less than the run-to-run spread
(about 10 MiB). The peak is in the archive span, not in the plan.

## Live (retained) memory at each phase marker (3 runs, exact 3/3)

Idle heap before the load is 11.3 MiB.

| Marker (live set after a forced GC) | Heap MiB | External MiB | Total MiB |
| --- | --- | --- | --- |
| `seal_stage_plan:exit` | 49.6-49.7 | 4.9-6.3 | 54.5-56.0 |
| `seal_stage_archive_begin:enter` | 49.6-49.7 | 3.7 | 53.3-53.4 |
| `seal_stage_archive_segments:exit` (every 16th segment, two in flight) | 50.2 | 31.1 | 81.2-81.3 |
| `seal_stage_archive:exit` | 48.6 | 3.7 | 52.3 |
| `seal_stage_emit_begin:enter` | 42.5-42.6 | 3.6 | 46.1-46.2 |
| `seal_stage_payload_put:exit` | 42.7 | 3.6 | 46.3 |

## What this shows

1. **About 38 MiB of the heap is the scan, held until the end of the seal.** The live heap at the end of the plan is 49.7 MiB against 11.3 MiB idle. The planner
   nulls `latestList`, but `sourceHolder.discovery` is kept because `emit` (`iterateLedgerItems`) opens a second merge over the same scan, so the array of objects
   (about 2.7 KB each in memory against about 1.5 KB as JSON text, 28.3 MB as NDJSON for the fixture's 14k items) lives through the archive and the emit.
2. **About 28 MiB of external memory is live while archive segments are in flight** (31.1 against 3.7 MiB outside the archive). With the bucket stand-in this
   includes whole-file Buffers and Node's externalised large strings, so it is an upper bound for what a streaming R2 client holds; it is the part that depends on
   `ARCHIVE_SEGMENT_CONCURRENCY` (rejected in the first slice: +0.5% peak, +8% wall at 1).
3. The peak is the sum of 1 and 2 plus transient garbage: retained scan (about 50 MiB live heap) + in-flight segments (about 31 MiB external) at the archive span.

## Candidate measures (not implemented here)

| Measure | Estimated effect on the retained set | Cost and risk |
| --- | --- | --- |
| Hold the scan as compact JSON text and parse per key in the merge | estimated -14 MiB heap; **measured and not shipped, see [the 10 December record](epg-seal-compact-scan-rejected-air-917-2026-12-10.md): -3.4% peak, about -2 MiB live, because the records are almost all one description string** | `holder.discovery` is read by the planner, `emit`, `publishD1Generation` and the Discovery handoff; `openDiscoveryMerge` groups every raw by key. About 150-250 ms CPU for one stringify and two lazy parses. Needs byte and order parity tests across every consumer. |
| Spool the merged active items from the collect pass and stream them in `emit` | drops the scan after the collect pass | An extra R2 object and lifecycle: new persisted state, which the compute-first principle makes the burden of proof. Not recommended without a concrete need. |
| Lower in-flight segment memory (stream-encode instead of `JSON.stringify` then encode) | a few MiB of the external 28 | Small; the first slice already removed two of three copies. |

The compact-scan measure alone would bring the cumulative reduction against the original baseline to roughly 25%, the lower edge of the target, and only on this proxy.

## Reproduce

```bash
node scripts/epg-path-a-feasibility.mjs build   --dir <new-empty-dir> --active 14000 --archived 46000 --item-bytes 1500
AIR917_LIVE=1 node scripts/epg-path-a-feasibility.mjs measure --dir <dir> --departures 1973 --returns 200 --heap-mb 128
node scripts/epg-path-a-feasibility.mjs measure --dir <dir> --departures 1973 --returns 200 --heap-mb 128 --repeat 5
```
