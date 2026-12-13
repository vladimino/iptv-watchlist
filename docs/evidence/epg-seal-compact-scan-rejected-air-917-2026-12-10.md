# EPG `seal_stage`: compact scan measured and not shipped (AIR-917, part B)

Date: 10 December 2026 (UTC). Offline only: no Cloudflare, no production, no network, no production data. Follows the [profile](epg-seal-plan-retention-profile-air-917-2026-12-09.md),
whose candidate 1 (hold the scan as JSON text and parse it per key) the Controller approved for a measured prototype on the sealed path. **Result: the effect is real but small
(-3.4% median simultaneous peak, about -2 MiB of live heap), far below the hypothesis (about -14 MiB, -10%), so no `src/` change is shipped.** Part B is not complete: the 25-30%
engineering target is not reached (cumulative proxy reduction about 16-19% against the original baseline: -15.8% first slice, about -3.4% more for this prototype).

## What was tried

On the sealed path only (`stageSealedGeneration`), before the plan, `holder.discovery` was turned into `{keys, texts}` (one canonical key and one JSON text per candidate, in scan
order) and `openDiscoveryMerge` parsed a text when its key was taken, so the plan, the collect pass and the emit pass saw the same candidates as before. A scan was compacted
only if every element survived `JSON.parse(JSON.stringify(x))` unchanged (no undefined, non-finite number, bigint, symbol, function, hole, `toJSON` conversion or non-plain object),
otherwise the array came back untouched. Legacy and non-sealed writers, per-key duplicates in the scan, the stored-ledger duplicates, re-entry rows, ordering, the archive manifest
and digests and every fence were unchanged. The prototype had a core test (merge parity over duplicates, a second pass, unsafe scans stay arrays, a WeakRef proof that the original
objects are unreachable and that the same probe fails with the compaction off, and a 6-day bounded flow through the real planner and seal that wrote byte-identical R2 objects and D1
rows with the compaction on and off) and a mutation check of the group order. All of it passed, and so did the existing bounded-ledger rehearsal and fence, archive, seal-publish, retention, stream-parity and commit-memory tests unchanged (targeted runs, not the whole suite,
since nothing was going to ship).

## Measurement

Matched pair on one stand (`scripts/epg-path-a-feasibility.mjs measure`, same fixture: 14k active items, about 99 MB archive, 1973 departures, 200 returns; Node v22, 128 MB old-space
cap): `origin/main` (`5cf0522`, the first slice included; its four-file difference to the tree the base ran on is in `src/personal-*.js`, not the EPG path) against the same tree with the prototype.
Four rounds of five fresh-process runs per arm, base and candidate interleaved. Every run: exact, failed 0, OOM 0.

| Simultaneous heap+external peak, MiB | Round 1 | Round 2 | Round 3 | Round 4 | Median of round medians | Overall min-max |
| --- | --- | --- | --- | --- | --- | --- |
| Base (median per round) | 125.7 | 123.2 | 124.5 | 123.3 | 123.9 | 114.8 - 129.1 |
| Compact scan (median per round) | 117.8 | 119.7 | 119.6 | 119.9 | 119.7 | 113.7 - 127.5 |

- Peak: -3.4% on the median of round medians; the sign agrees in all four rounds, but the run-to-run spread is about 10 MiB and the ranges overlap.
- Stage wall time (ms, median per round): base 2366 / 2895 / 2513 / 2777, candidate 2582 / 2891 / 2364 / 2471: no measurable difference.
- R2 calls and bytes are identical in all 40 runs: 70 puts, 81 gets, 127,576,600 bytes written, 190,771,930 bytes read.
- **Content parity: all 40 runs have the same SHA-256** over the staged generation ledger, the manifest the pointer names, every segment it names and the seal publication, with
  per-run random UUIDs, the segment digest and wall-clock times masked (the new `parity` field of the harness). Before this the harness only checked item counts.
- Transient conversion peak: the stage-start span did not rise (66-67 MiB against 68-83 MiB for the base), so the conversion does not set a new peak.
- Live (forced-GC) heap at the end of the plan: 48.0 MiB against 49.7 MiB for the base (3 runs); at the emit start 44.5 against 46.2 MiB total.

## Why the estimate was wrong

The 38 MiB "scan" in the profile was the harness's retained scan, and I assumed the object structure was most of it (about 2.7 KB an object against 1.5 KB of text). A direct calibration on
the same 13,870 scan records (average 2,038 JSON bytes) shows the records are almost entirely one `description` string, which V8 stores once whatever the representation:

| Held as | Heap after a forced GC, MiB |
| --- | --- |
| Parsed objects | 29.8 |
| JSON texts (`JSON.stringify` of the parsed record) | 27.3 |
| JSON texts, flattened copy | 27.8 |

The saving is about 2.5 MiB (8%), which is what the profile run measured (-1.7 MiB). A representation change cannot reach the target because the bytes are the payload itself.

## Decision and what is not done

The prototype is **not shipped**: about -3 MiB at the peak, inside the noise of the proxy, for a second representation of `holder.discovery` that the planner, the merge and a test suite
would have to carry. The patch (about 110 lines) is not committed; it can be rebuilt from the description above if the measure is ever worth combining with another. No flag, schedule, migration, R2/D1 write, spool or manual production action was involved.

Next smallest candidates, none implemented and each needs its own measurement before it is worth a PR:

1. **Hold the scan compressed** (for example gzip of the JSON text, decompressed per pass): the descriptions are repetitive, so the retained scan could fall by a large share of its 27 MiB.
   Costs: CPU for one compression and two decompressions of about 24 MB (Node `zlib` and the Workers runtime differ, so it needs a measurement in the target runtime, not only here),
   an asynchronous merge input, and the same parity tests as above. This is the only candidate that attacks the 27 MiB directly.
2. **Allocation volume of the archive span** (the peak is reached there, with about 28 MiB of external memory in flight and the garbage of two segments' read, parse, stringify, encode and hash).
   Candidates are stream-encoding a segment and reading it through a pooled buffer. The first slice removed two of the three copies; the rest is a few MiB each.
3. ~~**Accept the first slice (-15.8%) and observe production** on the next natural EPG commit.~~ **Superseded by the production outcome below:** the observation was made and the natural EPG commit of 10 Dec did not publish.

## Production outcome of 10 Dec 2026 (recorded after this measurement)

The scheduled EPG of 10 Dec 2026 (due 16:00Z) did not publish with the accounting fix (A) and the first slice of B deployed. Workers Observability (read-only, service `iptv`, trigger `epg_20261210_0`) shows five `Worker exceeded memory limit.` between 16:02Z and 17:41Z; the run ended `budget_exhausted` at 5 of 5 consecutive interruptions (17:45Z). In the three attempts that logged `seal_stage enter`, the kill came 2.2-3.5 s later with **no** `seal_stage_plan exit` and no `epg_memory_boundary`, i.e. inside the plan (the existing log lines are unconditional), not in the archive span where this harness reaches its peak; the fourth attempt has no `seal_stage enter` line and the fifth ended inside `epg_input_scan` (no scan exit). A missing exit is the last confirmed point, not proof of the exact allocation. The harness peak (archive span, 125 MiB) and the production kill point therefore do not match, and the harness never measured the input scan; the -15.8% and the -3.4% are proxy figures for a different span than the one that failed.

## What the evidence does and does not prove

- The compact scan was **not shipped**: the prototype is not retained in this PR (only the patch and its test were kept outside the repository as measurement artifacts), and `src/` is unchanged.
- The content-parity SHA-256 is a **normalized** parity: random UUIDs, the per-segment `sha256` values and ISO millisecond timestamps are masked by regular expressions before hashing. It shows that the staged ledger, manifest, segments and seal publication carry the same content and order with and without the prototype; it is **not raw byte identity** and cannot by itself certify segment integrity or timestamps. Evidence for any future fix must add an explicit raw digest and manifest validation and field-specific masking instead of broad patterns.
- The measurements were not independently reproduced by a second party.

## Reproduce

```bash
node scripts/epg-path-a-feasibility.mjs build   --dir <new-empty-dir> --active 14000 --archived 46000 --item-bytes 1500
node scripts/epg-path-a-feasibility.mjs measure --dir <dir> --departures 1973 --returns 200 --heap-mb 128 --repeat 5   # prints paritySha256 and parityParts
```
