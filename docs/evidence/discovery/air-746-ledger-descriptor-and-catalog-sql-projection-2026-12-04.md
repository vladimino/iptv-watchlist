# AIR-746: the chunk's ledger descriptor and SQL catalog projection (4 December 2026)

Card: [AIR-746](https://trello.com/c/T0iX71Sf). Follows [the first AIR-746 report](air-746-chunk-catalog-projection-2026-12-02.md), whose delivery (PR 1223) did not remove the kills: the production acceptance of 3 December failed.
All times are UTC. Aggregates only: no titles, film ids, payloads or credentials.

**What was done.**
- Read-only: the Workflow history (steps and attempts) of the 25 Discovery instances of one generation (3 December 2026, 16:02 to 21:07 UTC). Nothing was run in production: no chunk, retry, lease reset, flag, Task or write.
- Offline: the Worker's sources in a Node `vm` context on a sqlite D1 stand-in, a sampling allocation profile, and the built bundle in local workerd, on a synthetic generation of the production shape.

**Verdict.**
- The kills are not at the end of the chunk and not in its TMDB phase: 94% of the killed attempts end within 15 s of their start, and a chunk that completes runs 27 s.
- A chunk that is the first of its Workflow instance was killed in 0 of 25 attempts. A chunk that follows another in the instance was killed in 116 of 407 attempts (28%), at every position from the second on.
- Two reads that the chunk made on every start were removed. Offline, the steady chunk's heap without a forced collection falls from 168 to 67 MB (total) and its allocation volume from 142 to 86 MB, with identical persisted results.
- The production acceptance is **not** established. The mechanism below fits the production pattern but is not proven on the platform, and one local workerd figure points the other way (section 5).

## 1. What production showed (read-only)

Workflow history of instances 0 to 24 of one generation, all on one Worker version. Counts are attempts of `chunk-*` steps unless said otherwise.

| Observation | Value |
| --- | --- |
| Killed attempts (`Worker exceeded memory limit`) | 116 `chunk`, 1 light step (`plan`) |
| Killed attempt ended after (from its start) | under 2 s: 2; 2 to 6 s: 18; 6 to 15 s: 90; 15 to 30 s: 4; 30 to 60 s: 2 |
| Completed real chunks (last attempt 20 s or more) | 182; median total 26.8 s, of which TMDB 14.5 s, the ledger walk 1.3 s, the cheap pass 1.6 s |
| First `chunk` step of an instance | 25 attempts, 0 killed |
| Second and later `chunk` steps | 407 attempts, 116 killed; by position 2 to 6 and later: 31%, 26%, 31%, 21%, 34%, 28% |
| A killed attempt that follows a killed attempt | 0 of 117 (every kill follows a successful attempt) |

- The rate does not grow with the number of chunks already run in the instance. The step is between the first chunk and the rest.
- A kill in the first seconds is before the TMDB phase: it is the start of the chunk (the reads below), not its end.
- Assumption carried from the first report and not verified by this telemetry: the steps of one Workflow instance run in one isolate.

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
- **SQL projection.** The projecting catalog read (`options.project` with the new `options.fields`) lets D1 return `json_type` and `json_extract` columns for the named fields instead of the payload. Rows 32.7 MB to 1.15 MB, the same statement count and, on the stand-in's SQLite, the same time (0.1 s). The film built from the columns has exactly the own properties and values of the parsed payload for those fields (a field present, absent or an explicit null; numbers, booleans, arrays, objects). A payload SQLite cannot parse fails the projected statement, and the read then runs the whole-payload statement, which gives the same typed `discovery_unavailable` as before. Field names are code constants checked against a pattern and never caller data. The SQL projection is chosen from plain data properties of the options, so an over-cap read still does not look at the options.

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

The bundle of each version in `wrangler dev --local` (a production Workflow instance on a fixture that already ran one chunk), 90 s, the isolate's heap read through the inspector, the process RSS from `/proc`. Two runs each:

| | `main` | Descriptor and SQL projection |
| --- | --- | --- |
| Highest `used` | 67.4, 67.4 MB | 101, 106 MB |
| Highest `committed` | 191, 194 MB | 165, 188 MB |
| Lowest `committed` after the first 15 s | 145, 147 MB | 120, 118 MB |
| Process RSS, highest | 889, 871 MB | 760, 791 MB |
| TMDB calls in 90 s | 243, 245 | 298, 305 |

The highest `used` is **higher** with the change (in earlier runs of the descriptor-only build: 90 to 97 MB against 67.4, three of three). The other three figures are lower or better. I do not reconcile this:
- Local workerd enforces no memory limit, so V8 has no pressure to collect, and `used` counts garbage not yet collected. The change runs about 22% more chunks in the same time, which allocates more between collections. That is an explanation I have not tested.
- A V8 heap flag (`--max-old-space-size`) on the same bundles gave non-monotonic results (a build survived 100 MB and died at 112 MB, the other the reverse) and is not used.
- The RSS of the workerd process holds the local D1's SQLite and is not the isolate's memory.

## 6. Limits

- Node's heap and local workerd are not the platform's isolate. Which memory the platform counts when it kills an attempt (`used`, `committed`, or the process total) is not established; the production telemetry gives no peak.
- The mechanism (the garbage of the previous chunk, plus the allocation of the next chunk's first seconds, over the limit) fits the telemetry of section 1 and the Node figures of section 4. It is not proven on the platform.
- The first report named two contributors as separate (the observation and show pages, the slot replay). They were the one whole-ledger read; the replay's own allocation is in the steady figures above.
- What is left per steady chunk (offline): the alias index (`indexFilm`, about 26 MB sampled), the building of the projected films (`filmFromFields`, 13 MB) and the stand-in's own cost.
- The data is synthetic; the TMDB stub answers instantly, so the chunks are much faster than production's 27 s.

## 7. The natural observation window (to be confirmed by the card's coordinator)

The baseline is section 1 (the Workflow history of 3 December after delivery of PR 1223) and the first report's section 7 (2 December). Evidence source: the Workflow history of the instances after delivery of this change, read-only; the operational status for `lastUsefulProgressAt`.
- **Window.** Six consecutive full hours of Discovery on the delivered version, as in the first report. The slot replay hours and the steady hours are reported separately.
- **Memory.** Killed `chunk` attempts per full hour in every hour clearly below the baselines (3 December: 21, 26, 24, 23, 21 in the full hours; 2 December: 5 to 9), reported together with the killed light steps. Report the rate of kills among the chunks that follow the first in an instance (baseline 28%) and among the first chunks (baseline 0 of 25).
- **Useful progress.** Real chunks per full hour not fewer than 18 (the baselines' full hours without an outage), and `lastUsefulProgressAt` advancing in every full hour.
- **Meaning.** A window without any kill of a `chunk` step and without a killed light step is the acceptance. Fewer kills but not none confirms this change's effect and keeps the card open for the next contributor of the list in section 6. No change in the rate means the mechanism of section 6 is wrong, and the investigation reopens at the platform's metric. One quiet hour proves nothing.
