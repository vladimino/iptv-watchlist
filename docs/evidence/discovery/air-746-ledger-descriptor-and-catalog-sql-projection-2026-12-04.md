# AIR-746: the chunk's ledger descriptor and SQL catalog projection (4 December 2026)

Card: [AIR-746](https://trello.com/c/T0iX71Sf). Follows [the first AIR-746 report](air-746-chunk-catalog-projection-2026-12-02.md), whose delivery (PR 1223) did not remove the kills: the production acceptance of 3 December failed.
All times are UTC. Aggregates only: no titles, film ids, payloads or credentials.

**What was done.**
- Read-only: the Workflow history (steps and attempts) of the 25 Discovery instances of one generation (3 December 2026, 16:02 to 21:07 UTC). Nothing was run in production: no chunk, retry, lease reset, flag, Task or write.
- Offline: the Worker's sources in a Node `vm` context on a sqlite D1 stand-in, a sampling allocation profile, and the built bundle in local workerd, on a synthetic generation of the production shape.

**Verdict.**
- The kills are not at the end of the chunk and, judging by elapsed time alone, not in its TMDB phase (an inference, not proof): 94% of the killed attempts end within 15 s of their start, and a chunk that completes runs 27 s.
- A chunk that is the first of its Workflow instance was killed in 0 of 25 attempts. A chunk that follows another in the instance was killed in 116 of 407 attempts (28%), at every position from the second on.
- Two reads that the chunk made on every start were removed. Offline, the steady chunk's heap without a forced collection falls from 168 to 67 MB (total) and its allocation volume from 142 to 86 MB, with identical persisted results.
- The production acceptance is **not** established. The mechanism below fits the production pattern but is not proven on the platform, and one local workerd figure, the highest `used` heap, points the other way and is not reconciled (section 5).

## 1. What production showed (read-only)

Workflow history of instances 0 to 24 of one generation, all on one Worker version. Counts are attempts of `chunk-*` steps unless said otherwise.

| Observation | Value |
| --- | --- |
| Killed attempts (`Worker exceeded memory limit`) | 116 `chunk`, 1 light step (`plan`) |
| Killed attempt ended after (from its start) | under 2 s: 2; 2 to 6 s: 18; 6 to 15 s: 90; 15 to 30 s: 4; 30 to 60 s: 2 |
| Completed real chunks (last attempt 20 s or more; this report's own definition) | 182; median total 26.8 s, of which TMDB 14.5 s, the ledger walk 1.3 s, the cheap pass 1.6 s |
| First `chunk` step of an instance | 25 attempts, 0 killed |
| Second and later `chunk` steps | 407 attempts, 116 killed; by position 2 to 6 and later: 31%, 26%, 31%, 21%, 34%, 28% |
| A killed attempt that follows a killed attempt | 0 of 117 (every kill follows a successful attempt) |

- The count of 182 is this report's duration rule only. The controller's counts for the same history are 199 duration-qualified chunks and 182 chunks with useful progress; I did not intersect my set with either, so the equal 182 is not shown to be the same set, and no denominator below or in section 7 uses my count. Denominators come from the controller's definitions.
- The rate does not grow with the number of chunks already run in the instance. The step is between the first chunk and the rest.
- A kill in the first seconds is consistent with the start of the chunk (the reads below) rather than its end; the phase is attributed from elapsed time alone.
- Not verified by this telemetry: that the steps of one Workflow instance share an isolate. The first-versus-later split is a correlation that fits a shared isolate; it is not proof of one.
- A kill's elapsed time says when it came, not which phase it was in. "Before the TMDB phase" is an inference from elapsed time alone (in a completed chunk the ledger walk and the cheap pass take about 3 s before the TMDB phase), not proof that TMDB was never reached.

## 2. Where the chunk allocated

The first report took the heap that a forced collection leaves (the live set) as the measure. A runtime that counts what it has not yet collected sees the allocation of the previous chunk too. A sampling heap profile (objects collected by minor and major collections included) of six steady chunks, per chunk:

| Function (inclusive) | Before | After |
| --- | --- | --- |
| Whole chunk (sampled) | 142 MB | 86 MB |
| `readCatalog` | 92 MB | 17 MB |
| `indexFilm` (the alias index) | 25 MB | 26 MB |
| `resolvePagedDiscoveryChunk` | 28 MB | 30 MB |

The remainder of the "after" figure includes the stand-in's own cost (its row decoding and the sqlite session, about 35 MB) that production does not have.

The two reads, both made on every chunk start:
1. **The whole ledger.** Under D1 authority a ledger of 20,000 rows or fewer was read whole by `loadJSON` (`readLedger`: 13.9k observations, 25.9k show rows, a Map), and the chunk dropped it at once, keeping the count and the archive descriptor. This was the "observation and show pages" of the first report (45 MB live) and the 75 MB peak of its first chunk.
2. **The catalog payloads.** The catalog read returned 32.7 MB of payload text (13,488 Films, two-byte strings), parsed each into an object, kept nine fields and discarded the rest.

## 3. The change

Both inside the existing reads, with no new storage, protocol, authority or flag.
- **Ledger descriptor.** `readLedger` accepts `options.descriptor`; the chunk passes it. It answers the paged descriptor the reader already gave above the 20,000-row cap (size, archive, ledger mode) without reading a row. The R2 reader ignores the option and streams as before; the status reader and every other caller do not pass it.
- **SQL projection.** The projecting catalog read (`options.project` with the new `options.fields`) lets D1 return `json_type` and `json_extract` columns for the named fields instead of the payload. Rows 32.7 MB to 1.15 MB, the same statement count and, on the stand-in's SQLite, the same time (0.1 s). The film built from the columns has exactly the own properties and values of the parsed payload for those fields (a field present, absent or an explicit null; numbers, booleans, arrays, objects). The projected statement fails closed (review of 4 December): a failing statement is a typed `discovery_unavailable` with the D1 error as its cause and is not retried as the whole-payload read, which would rebuild the 32 MB allocation during the failure. Every column is guarded by `json_valid` (strict RFC 8259; it rejects the JSON5 that `json_extract` accepts) and a row that is not strict JSON is a typed `discovery_unavailable` of the whole read, not a filtered row. The supported invariant is that stored payloads are `JSON.stringify` output (the only writer); the unprojected whole-payload read stays for callers that do not pass `fields`. Field names are code constants checked against a pattern and never caller data. The SQL projection is chosen from plain data properties of the options, so an over-cap read still does not look at the options.

## 4. Results (offline)

**Heap without a forced collection**, steady chunks (the third onward) of 12 chunks in one process on a production-shaped fixture (13,488 catalog Films, 13,916 active observations, 3,000 programme Films), `--ondemand --flush`:

| | `main` | Descriptor only | Descriptor and SQL projection |
| --- | --- | --- | --- |
| `heapTotal` | 168 to 169 MB | 110 MB | 66 to 68 MB |
| `heapUsed` | 137 to 145 MB | 83 to 90 MB | 29 to 43 MB |
| Live set after a collection | about 18 MB | 19.5 MB | about 19 MB |
| RSS plateau | 489 MB | 250 MB | 231 MB |
| Wall time of a steady chunk (TMDB stub) | 1.3 to 1.6 s | 0.55 to 0.65 s | 0.5 to 0.66 s |
| First chunk, `heapTotal` | 97 MB | 98 MB | 62 MB |

- `external` and `arrayBuffers` are flat (38.7 and 35.2 MB) over all chunks: nothing outside the JS heap grows between chunks in the Node process.
- The live set after a collection is about the same in the three columns. The difference is garbage, which is why the first report's measure did not show the production pattern.
- `main` in the second and later chunks is at 168 MB against the platform's 128 MB, in the first chunk at 97 MB. That is the production pattern of section 1 (no kill in the first chunk, 28% after it). It is a fit between two observations, not a platform measurement.

**Same results.** 14 chunks on one fixture, `main` against this change: 12,546 decisions, 13,488 admissions (whole payloads) and 8,000 show assignments, identical; the chunk outcomes (`checked`, `touched`, `tmdbCalls`) are identical; `remaining` differs by one at chunks 8 and 12 (930 and 898 against 931 and 899), which I attribute to the clock-dependent selection window (the second run started a minute later) and have not proven. A comparison on a 4-chunk window showed 188 more show assignments after the descriptor change: the replay is time-boxed and the whole-ledger read no longer spends its time; at 14 chunks both end at 8,000.

**Tests.** `tests/discovery-chunk-ledger-descriptor.mjs`: the descriptor reads no row, the option off reads as before, a real chunk issues no whole-ledger read and persists the same decisions, admissions and shows as the chunk that read it whole (three mutations fail it). `tests/discovery-catalog-sql-projection.mjs`: the projected film has the same own properties and values as the parsed one on eight payload shapes, one statement without the payload, the typed failures, the field-name pattern (five mutations fail it). The comparison run of `tests/discovery-chunk-catalog-projection.mjs` now also reads without the SQL projection.

## 5. Local workerd

Reworked after the independent review of 4 December. Four bundles in `wrangler dev --local`, each built from the same tree (`main` at the base of this branch; descriptor only, which is the final code with the `fields` option left out of the catalog call; projection only, with the `descriptor` option left out of the ledger call; and the final code). The same fixture (one chunk already run, a continuation record present), two runs each in alternating order, 90 s, the Worker isolate's heap read through the inspector every 25 ms (`Runtime.getHeapUsage`), the process RSS from `/proc`. Local workerd enforces no memory limit and the inspector cannot force a collection, so `used` counts garbage not yet collected.

**Harness against Worker.** `used` and `committed` are the isolate's own heap: the TMDB stub, wrangler and the sampler are other processes and are not in it; the local D1 (SQLite) runs in the workerd process outside the isolate heap, so it is in the RSS column only. Differences in `used` are therefore the Worker's allocation and V8's collection timing.

**Equal work.** A chunk makes 16 TMDB calls here, so the first 15 chunks are the first 240 calls; the samples are binned by `calls / 16` (a bin is approximate: a chunk's boundary falls inside a sample interval). The per-chunk peaks, first chunk separated from the later 14 (two runs per build):

| Build | First chunk, peak `used` | Later chunks, median of per-chunk peaks | Highest `used` in 90 s | Highest `committed` | Time to 240 calls | RSS, highest |
| --- | --- | --- | --- | --- | --- | --- |
| `main` | 45.2, 45.2 | 66.9, 66.6 | 67.4, 67.6 | 191.5, 190.7 | 87.8, 85.2 s | 871, 858 MB |
| Descriptor only | 92.4, 99.5 | 67.3, 67.2 | 94.5, 99.5 | 189.0, 188.7 | 81.6, 78.7 s | 775, 743 MB |
| Projection only | 96.0, 35.8 | 54.0, 56.7 | 97.7, 96.0 | 159.4, 160.8 | 79.8, 82.3 s | 774, 720 MB |
| Both (final code) | 39.1, 36.0 | 74.6, 67.9 | 109.8, 102.3 | 176.6, 171.0 | 71.4, 73.5 s | 741, 728 MB |

- **Statements.** The 15 chunks of a build make the same TMDB calls (240). The descriptor removes two ledger statements per chunk start (observations, shows); the projection keeps one catalog statement and returns 1.15 MB of rows instead of 32.7 MB. The local D1 here is not instrumented; these counts are from the Node stand-in (section 4).
- **Throughput.** The final code takes 71 to 73 s for the same 15 chunks, against 85 to 88 s for `main` (about 15% less), with `committed` about 15 to 20 MB lower at its highest and RSS about 130 MB lower.
- **The `used` peak.** `main` sits at a flat ceiling of 67.4 to 67.6 MB in every later chunk. Every changed build has a **higher** peak, 94 to 110 MB, and these peaks are not tied to one change: the descriptor-only build and the projection-only build each show it, in different chunks (descriptor only mostly in its first two chunks, projection only in sporadic chunks, the final code in the middle chunks), while the per-chunk medians are the same or lower than `main`'s (projection only 54 to 57 against 67). The peak is an uncollected-garbage figure sampled in a runtime with no memory pressure, and `main`'s flat 67 MB looks like a collection threshold that the changed builds, with less garbage and a smaller `committed`, do not hit in the same places. I did not test that explanation.
- **What this does and does not show.** It does not show that the platform kills fewer attempts, and it does not show that it kills more: the platform's metric (`used`, `committed` or the process total) is unknown. If it were `used`, the 94 to 110 MB peaks against 67 MB would be a regression; if it were `committed` or the process total, the change is lower in all three. That is why the delivery case below is incremental and observable, not a promise.

**Incremental delivery case.** The change removes two reads that every chunk made, with the same persisted results (section 4 and the tests), lower `committed` and RSS and shorter wall time in the closest runtime, and 40% less allocation volume offline. It carries one unresolved signal (the higher local `used` peak). The production observation window of section 7 can falsify it, the delivery changes no state, and a rollback is a plain revert of the commit.

Other runs of the same bundles are in the scratchpad of the session only; V8 heap flags (`--max-old-space-size`) gave non-monotonic results in an earlier attempt (a build survived 100 MB and died at 112 MB, the other the reverse) and are not used.

## 6. Limits

- Node's heap and local workerd are not the platform's isolate. Which memory the platform counts when it kills an attempt (`used`, `committed`, or the process total) is not established; the production telemetry gives no peak.
- The mechanism (the garbage of the previous chunk, plus the allocation of the next chunk's first seconds, over the limit) fits the telemetry of section 1 and the Node figures of section 4. It is not proven on the platform.
- The first report named two contributors as separate (the observation and show pages, the slot replay). They were the one whole-ledger read; the replay's own allocation is in the steady figures above.
- What is left per steady chunk (offline): the alias index (`indexFilm`, about 26 MB sampled), the building of the projected films (`filmFromFields`, 13 MB) and the stand-in's own cost.
- The data is synthetic; the TMDB stub answers instantly, so the chunks are much faster than production's 27 s.

## 7. The natural observation window (to be confirmed by the card's coordinator)

Reworked after the independent review of 4 December. The baseline is section 1 (the Workflow history of 3 December after delivery of PR 1223) and the first report's section 7 (2 December). Evidence source: the Workflow history of the instances after delivery of this change, read-only; the operational status for `lastUsefulProgressAt`. No manual workload, chunk, retry or Task is run to fill the window.
- **Cumulative active observation, not six consecutive clock hours.** A generation's queue may drain in about five hours, as already observed, so six consecutive hours cannot be demonstrated and an early legitimate drain is not a failure. The window is at least **six hours of active Discovery time summed over complete natural generations**: a complete generation is one that ran until its queue drained on the delivered version; its active time is the span from its first to its last `chunk` attempt, minus any gap with no attempt longer than 10 minutes. Idle time between generations is excluded. If one generation gives fewer than six hours, the next natural generation continues the count. Generations with a code version other than the delivered one are not counted.
- **Reported per generation and in total.** For each generation and for the sum: active hours; `chunk` attempts, split into the first `chunk` step of each instance and the later ones (denominators stated, for example "k killed of n attempts"); killed `chunk` attempts and killed light steps (`plan` and the others); the replay and steady phases separately; and real chunks per active hour using the controller's definition (the 182 useful-progress chunks of the baseline, not this report's duration rule).
- **Controller clarifications (re-review of 4 December).** Report duration-qualified successful chunks (last attempt 20 s or more) and `usefulProgress` chunks as two separate counts, never merged. Keep the original baseline of at least 18 real chunks per hour together with `lastUsefulProgressAt` advancing; a stalled gap is not hidden by excluding it from throughput (only idle time between generations with nothing to do is excluded from the active time). Count every kill in the observed generations, including incomplete or failed generations, and do not reset adverse evidence at an unrelated deployment; pool only versions independently confirmed to retain equivalent Discovery code. Any kill fails the acceptance. A materially worse rate or stalled progress requires immediate reassessment, not waiting out the six hours. An early legitimate drain is not a failure. No manual workload.
- **Acceptance.** In the whole cumulative window: **zero** killed `chunk` attempts and **zero** killed light steps; real chunks per active hour not fewer than 18 (the baselines' rate in active hours); `lastUsefulProgressAt` advancing in every active hour. The kill rates of the baseline for comparison: 21, 26, 24, 23 and 21 killed `chunk` attempts per full hour on 3 December, 5 to 9 on 2 December; 116 of 407 later chunks (28%) and 0 of 25 first chunks.
- **If some kills remain** (fewer than the baseline but not zero): the card stays open. That is a **correlation** with this change's delivery, not a causal attribution: the platform's memory metric and the isolate sharing are not established, and the workload of a generation differs from the baseline's. The next contributor of section 6 is then the candidate. **No change in the rate** means the mechanism of section 6 does not explain the kills and the investigation reopens at the platform's metric. A window without kills is evidence for this change only together with the workload shown above; one quiet hour proves nothing.
