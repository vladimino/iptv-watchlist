# AIR-630 queue rebuild: catalog projection, first offline measurement

Date: 29 Nov 2026 (UTC). Scope: offline measurement, plus the bounded L0 reads in addendum 8 (Worker logs and two `SELECT` statements). The offline part is the real Worker code over a sqlite D1 stand-in and an in-memory R2, with the D1 prediction and auxiliary authority (`aux: 'd1'`). No production write, Scheduled Task, flag or lease action.

## What this does and does not establish

- **Not an accepted RCA.** The production `exceededMemory` events of AIR-630 were not reproduced. A local heap number is not the workerd isolate limit, and the harness (sqlite JSON rows, in-memory R2) is part of every number below.
- **Observed (offline):** the catalog was read whole, unprojected, twice per start: by `buildPredictionQueue` (`loadCatalogForQueue`) and again by `predictionEventSnapshot` (the coverage read of the `persist` stage, which was found with a stack trace of the unprojected `discovery_catalog_read` line). Both only need identity, genres, showing starts, `epgLastAiring` and `discoveredAt`, plus the admission-policy verdict.
- **Change:** both reads use the existing `DiscoveryAuthority` `project` hook (AIR-519/AIR-586). The policy verdict is taken from the full record while the row is parsed and carried as `queuePolicyExcluded`; the film stays in the catalog, so coverage counts and queue membership are unchanged (`tests/prediction-queue-catalog-projection.mjs` compares the projected and the unprojected run).

## Reproduction

```
git worktree add /tmp/base <baseline ref>      # baseline: main 51152b7f
cp scripts/prediction-queue-benchmark.mjs /tmp/base/scripts/
node --expose-gc scripts/prediction-queue-benchmark.mjs --films 13500 --shows 6 --scenario current|generation
```

Fixture: 13,500 admitted films, 6 showings, 12 actors, 600-character overview and 3 genres each; `generation` replaces the published programme run before `batch/start` (`refreshRounds` 1, 3 preflights); `current` reads the queue just rebuilt. Sampling: `heapUsed + external` at every D1 statement and R2 read, after a forced GC before each step; `peakAbs` is the absolute peak. Baseline: `origin/main` 51152b7f; head: this branch. Node 22, one machine, 2-3 runs each.

| Step | baseline peak (abs) | head peak (abs) | catalog reads | R2 / D1 calls |
| --- | --- | --- | --- | --- |
| rebuild (`queue/reconcile`) | 125-126 MB | 97-102 MB | 1 whole -> 1 projected | unchanged |
| `batch/start`, `current` | 99 MB | 76 MB | 1 whole -> 1 projected | 36 / 88, unchanged |
| `batch/start`, `generation` | 146-154 MB | 129-152 MB (noisy) | 2 whole -> 2 projected | 51 / 135, unchanged |

Manifest (5 films, 13,329-13,330 bytes), preflights and `refreshRounds` are identical before and after. Process RSS stays about 1.0-1.1 GB in both (sqlite stand-in), so RSS is not informative here.

## Limitations and still open

- The `generation` start peak is dominated by stages after the rebuild (the `persist` stage and its queue write), and the difference there is inside the run-to-run noise; this change does not claim a bounded peak for a generation-switch start.
- The `generation` scenario switches the programme run label, not the Discovery catalog rows (they stay on the previous run); a real published-generation rebuild with new rows is not reproduced.
- S7, concurrent calls, the interruption/replay points and the unprojected id-keyed readers (`enrichment.js` fallbacks when the admission reader is not handled) remain open in AIR-630.
- Production confirmation needs the first natural start after the next EPG generation (no `exceededMemory`, manifest ready). No production action is taken here.

## Addendum: paired live-set probe of a generation-switch start (offline, second slice)

Invocation (fresh process per mode, base `main` 8aa067f7 plus this branch's script only, Node 22, one machine, one run each):

```
node --expose-gc scripts/prediction-start-live-set.mjs --mode natural
node --expose-gc scripts/prediction-start-live-set.mjs --mode forced
```

Fixture and start are those of `scripts/prediction-queue-benchmark.mjs` (13,500 films, 6 showings, D1 prediction and auxiliary authority, programme run replaced before the start, a labelled scheduled start with `taskId`). Sampling points are identical in both modes (every D1 statement and every R2 get/put, 287 points); `forced` runs `gc()` at each point, `natural` does not. The script asserts a 200 reconcile, a 200 start with five films, a run with a lease epoch, `refreshRounds` 1 and the stages `queue_refresh`, `persist` and `manifest_ready` in the telemetry. Units are MiB. Scope: this is the labelled (`taskId`) FULL-MANIFEST start, not the production `answer: 'envelope'` path; envelope and part readback parity is deferred to the existing follow-up. Both runs: 5 films, `answerBytes` = `manifestBytes` 13,329, 3 preflights, 54 R2 / 153 D1 calls.

| | natural | forced GC |
| --- | --- | --- |
| baseline heap / external before the start | 17.1 / 5.0 | 17.1 / 3.6 |
| highest sample, heap + external | 182.6 (first run), 153.8 (rerun) | 35.7 |
| wall time of the start | 7.4 s | 9.1 s |

What is observed: with a GC forced at every sampling point the highest sampled heap + external is about 36 MiB; without forcing it reaches 154-183 MiB across two runs (the run-to-run spread is itself a limit of this evidence). The `external` part stays at 3.6-5 MiB in all runs.

What is NOT established:

- **No stage attribution.** Samples carry no stage label and no per-stage memory figure is given: a D1 batch fires the harness hook once per statement while the stage telemetry counts the batch as one call, so the two sequences cannot be matched. An earlier revision of this addendum tagged samples by call-count ordinal; that attribution (including "mostly `persist`") is withdrawn. Only the telemetry's own stage timing and call counts are reported: see the `stages` field of the script output.
- Provenance of the uncollected objects is not established; the rebuild and `persist` both remain hypotheses. Forced GC changes collection behaviour, and code between two sampling points (the rebuild's computation, the queue serialization) is never sampled, so neither mode gives a transient peak or a workerd bound.
- The earlier `prediction-queue-benchmark.mjs` divides by 1,048,576, so its "MB" figures are MiB (a previous review comment called them decimal MB in error); it still differs from this probe in fixture detail, sampling hooks (no R2 put sampling) and measures an absolute sampled peak without forced GC, so the numbers are not comparable point by point.

Still open in AIR-630: allocation provenance, a real published generation with new catalog rows, envelope-path parity, S7, concurrency, interruption/replay, the production OOM after #1124 and the natural production start.

## Addendum 2: allocation provenance of a generation-switch start, and the sort-key fix (29 Nov 2026)

`node --expose-gc scripts/prediction-start-allocation-profile.mjs` runs the same fixture as the benchmark (13,500 films, 6 showings, D1 prediction and auxiliary authority, programme run replaced, labelled `taskId` full-manifest start; not the `answer: 'envelope'` path) under V8's sampling heap profiler with objects collected by minor and major GC included. The table is **allocated volume per function while the start runs** (where bytes are created); it is neither the retained set nor the peak, and harness frames (sqlite stand-in, `next`/`filter`/`map` of `(vm)`, `receiveMessageOnPort`) are mixed in. Total allocated by one start on `main` 0b00e683: 672-673 MiB (two runs).

Largest Worker-code allocators of that start: `readCatalog` (`src/discovery-authority.js`, rows and row parse) 71 MiB; the `missing.sort` comparator of `buildPredictionQueue`, whose `earliestStart` built a `map`/`filter` array on every comparison, about 53 MiB (the second largest Worker-code allocator, all short-lived); the per-film `priority` map 22 MiB; queue encode/serialize (`encodeQueueDocument`, `storedQueueText`) about 19 + 27 MiB; `loadQueue` 7 MiB.

Change (revised after review): `earliestStart` is a scan without temporary arrays (finite `Number(start)` minimum, 0 when none, same comparator and order); no Map or per-film cache is kept, so the rebuild holds no extra live memory. The first candidate (a per-film `Map` key cache) was dropped for that reason.

Paired measurement, fresh process per run, base `main` 0b00e683 against this branch, same fixture, the probes asserting a 200 start, five films, a lease epoch, `refreshRounds` 1 and the `queue_refresh` and `manifest_ready` stages (labelled full-manifest start, synthetic programme-label switch; not the envelope path):

| | base | changed |
| --- | --- | --- |
| comparator frame (`earliestStart`, sampled) | 53 MiB | 0.4 MiB |
| total sampled allocation of the start | 671 MiB | 512 MiB |
| selected films (ordered) | tmdb_10008, 10017, 10026, 10035, 10044 | identical |
| R2 / D1 calls, `refreshRounds`, manifest bytes | 54 / 153, 1, 13,329 | identical |
| `scripts/prediction-start-live-set.mjs` forced GC, highest heap + external | 35.8 MiB (2 runs) | 35.8 MiB (2 runs) |
| same probe, natural GC | 187.7 and 178.2 MiB | 185.5 and 185.1 MiB |

Sampled allocation is an estimate, not an exact byte count. The aggregate difference (159 MiB) is larger than the comparator frame because the temporary arrays were attributed to the builtin `map`/`filter` frames below it; the remainder is not attributed further. The natural-GC maxima overlap between base and changed code (run-to-run spread about 10 MiB), so no material live-memory regression was observed; no peak reduction is shown and no workerd bound is claimed.

## Addendum 3: envelope path, current-queue control and corrections (29 Nov 2026)

Corrections to Addendum 2: "all short-lived" for the comparator allocations is withdrawn (a sampling profiler that includes collected objects shows where bytes were created, not how long they lived), and the 159 MiB aggregate difference of the whole-harness total is a sampled total, not a causal breakdown; only the comparator frame (53 -> 0.4 MiB) is directly attributed.

Probes on `main` b3eecd3b (includes the AIR-591 retirement), `scripts/prediction-start-live-set.mjs` and `scripts/prediction-start-allocation-profile.mjs` with the new `--answer full|envelope` option (and `--scenario generation|current` for the live-set probe). The probes share `scripts/prediction-start-probe-lib.mjs`: for `envelope` the start is the production compact answer (`taskId`, `answer: 'envelope'`) and the probe reads the stored manifest back through the real MCP `prediction_batch_manifest` part reader, asserting the envelope's hash and that profile, contract and the five film parts equal the stored manifest; both modes assert a lease epoch, `refreshRounds` (1 for `generation`, 0 for `current`) and the stages to `manifest_ready`. Fixture: 13,500 films, 6 showings, D1 prediction and auxiliary authority; `generation` replaces the programme run label (a synthetic label switch, not a real published generation). Two fresh processes per cell; every selection was the same five films.

Highest sampled heap + external (MiB), sampled at every D1 statement and R2 get/put:

| scenario | answer | natural GC | forced GC | R2 / D1 calls | answer / manifest bytes |
| --- | --- | --- | --- | --- | --- |
| generation | full | 185.0, 185.1 | 35.8, 35.8 | 54 / 153 | 13,329 / 13,329 |
| generation | envelope | 176.2, 184.9 | 35.8, 35.8 | 54 / 153 | 1,133 / 13,329 |
| current | full | 76.8, 76.8 | 31.8, 31.8 | 39 / 105 | 13,330 / 13,330 |
| current | envelope | 76.6, 76.6 | 31.8, 31.8 | 39 / 105 | 1,134 / 13,330 |

Measurements are start-only: sampling and profiling stop before the MCP part readback, so the part-delivery memory of the envelope path is not measured. Observed: the production envelope path and the full-manifest path give comparable sampled memory (equal or within the run-to-run spread, not identical measurements), the same calls and the same stored manifest; the answer is 1.1 KB instead of 13.3 KB. The current-queue start sits about 108 MiB below the generation-switch start at natural GC (76.8 vs 185.0) and 4 MiB below it at forced GC (31.8 vs 35.8): the extra memory of the switch is mostly not retained at the sampling points. Allocation profile (sampled bytes created, `generation`): `readCatalog` 71.5 MiB (both answers), `encodeQueueDocument` 18.8-18.9, `buildPredictionQueue` 11.6-14.8, `loadQueue` 6.6-6.7, `storedQueueText` 4.4-4.5; whole-harness totals 524 (full) and 512 (envelope). These are leads, not an established peak.

Not established: a real published generation (new catalog rows), retained versus transient provenance inside the rebuild (synchronous code between sampling points is not sampled), S7, concurrency, interruption/replay and a workerd bound.

## Addendum 4: live set inside the catalog read and the queue-encoding boundaries (29 Nov 2026, corrected after review of #1138)

Scope and limits. `node --expose-gc scripts/prediction-readcatalog-live-set.mjs natural|forced` runs `queue/reconcile` on the synthetic 13,500-film fixture (D1 prediction and auxiliary authority, base `main` bb016f91). It is a local Node stand-in measurement: not a workerd bound, not the `batch_start` path, not a published-generation fixture; the sqlite stand-in materializes result rows itself, so absolute MiB include harness memory. The probe now fails unless the reconcile answers 200, the catalog is read in exactly one pass (13,500 projection calls, one `discovery_admission` read) and, read back through `PredictionD1.openQueue` after the measured after-reconcile sample with the instrumentation removed (so the readback is outside every measurement boundary), the queue is d1-authoritative, pinned to programme `p1`, holds exactly 13,500 unique pending films whose hot and cold lists are disjoint and union to `pending`, and its counters equal the response. Observed in every run (two fresh natural, two fresh forced): all of that held. Order and exclusion semantics are not asserted by the probe; they are covered by `tests/prediction-queue-catalog-projection.mjs`. The instrumented run wraps `JSON.parse` and `JSON.stringify`: every `JSON.stringify` call, including small ones that are not logged, samples the live set (and under forced GC runs `gc()`) before it executes, so the forced numbers describe this instrumented run, not an untouched forced or natural execution. Sampling points: the projection hook (every 1,500th row; the first sample is taken after the rows are materialized and the first row parsed) and the entry of each JSON call above 100,000 characters. MiB of heapUsed + external; baseline 15.

| rows parsed | 1 | 1,501 | 3,001 | 4,501 | 6,001 | 7,501 | 9,001 | 10,501 | 12,001 | after the call |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| forced GC (2 runs, identical) | 42 | 40 | 38 | 36 | 35 | 33 | 31 | 29 | 27 | 21 |
| natural GC, run 1 | 70 | 71 | 73 | 43 | 47 | 52 | 57 | 47 | 52 | 86 |
| natural GC, run 2 | 70 | 71 | 72 | 42 | 47 | 51 | 56 | 46 | 51 | 110 |

What this shows, and does not. With GC forced, the live set declines during this one fixed-size parse loop while the projected catalog grows, consistent with the existing per-row payload release. It does not show that memory is bounded independently of catalog size (one size was measured), the 6 MiB left after the call (21 vs 15) is unattributed harness plus retained state and is not shown to be catalog retention, and the natural-GC post-call value varies from 86 to 110 MiB between identical runs. No conclusion is drawn that no local `readCatalog` improvement exists.

Queue encoding, measured. The stored queue for 13,500 films is `dict1`-encoded: 501,257 characters in 13 pieces (the encoded text is ASCII, so bytes equal characters; the 501,251 JSON body plus the `dict1:` prefix). The plain document that it replaces is 4,001,253 characters (4.0 MB), not about 4 MiB estimated earlier from a per-film figure. The synchronous JSON boundaries of the rebuild (forced-GC live set at entry, MiB): plain stringify 21; parse of the plain 4.0 M-character document 24; stringify of the encoded body 30; its parse (the round-trip check) 31; further 4.0 M-character stringify calls 33, 35 and 22 (these are later stages of the rebuild, not separately attributed here); parse of a 4.0 M-character document 25; parses of 528,841 and 501,251 characters 26. Under natural GC the same entries read 68 to 106 MiB. So the encoding path holds the 4.0 M-character plain text, its parsed object and the encoded and decoded copies at the same time over a few synchronous steps, at a forced-GC live set of 21 to 35 MiB in this harness. Whether those copies overlap in workerd, and which are avoidable while keeping the exact serialized output, the round-trip guard and the failure semantics, is **not** established; a reversible local reduction (for example not re-parsing a document that was just serialized) remains an open candidate that needs a measured and tested change. The first 29.6 M-character parse in the probe output is the sqlite stand-in materializing the result rows and is a harness artifact.

Alternatives are not eliminated. (a) Projecting inside one SQL statement (`json_extract` of the needed fields) is a candidate if it can keep the full row validation (`canonicalIdentity` and `tmdbId` against the row), the admission-policy verdict, ordering and the fences; that has to be assessed, and it is not shown here to need a contract change. (b) A keyset-paged read does change the single-statement snapshot of ADR 0147 and must not be implemented without an owner gate. A proportional Concept Brief with a no-change option is the next step if a material fork remains after (a) and the encoding candidate are assessed.

Still open: a real published generation, S5/S7 envelope, concurrency and isolate pressure, interruption/replay, any workerd bound, and the production OOM after #1124, which remains unexplained. The S10 natural experiment is a separate owner authorization; nothing here touches a Task, a flag or production.

## Addendum 5: fewer copies in the queue encoding; SQL projection assessed (29 Nov 2026)

Same probe, same 13,500-film fixture, compared on one checkout (`main` cd221fdd versus this change). Both sides passed the probe's assertions (200, one catalog pass, d1 queue pinned to `p1`, 13,500 unique pending). Forced GC, live set at entry of each JSON call over 100,000 characters. The plain document is 4,002,753 characters and the encoded body is 501,252; `tests/prediction-queue-budget.mjs` still requires the stored text to round-trip to the same object, the `dict1:` prefix, the cap refusal and the plain R2 mirror.

| step | before (MiB) | after (MiB) |
| --- | --- | --- |
| stringify the plain document | 21 | 21 |
| parse that plain text back | 24 | removed |
| stringify the encoded body | 30 | 26 |
| parse the encoded body (round-trip) | 31 | 26 |
| stringify the decoded document (the guard) | 33 | 29 |
| stringify the parsed source again | 36 | removed |
| stringify the plain document again for the R2 mirror | 22 | removed |
| parse of the 4.0 M-character mirror body | 25 | 26 |

The last parse is the harness R2 stand-in (`records.set(key, JSON.parse(value))` in `tests/prediction-d1-flow-lib.mjs`), not Worker code. What remains in the Worker is one plain stringify, the encoded body, and one stringify of the decoded document: the guard still refuses the encoding unless that text equals the plain document exactly. Failure codes are unchanged (`prediction_domain_budget` / `queue_chars` for a document that is not a plain object, already encoded, or still over the cap; `prediction_domain_unavailable` when the round trip differs). Two fresh natural runs after the change read 83 and 84 MiB after the call; two forced runs both ended at 21 MiB. These are instrumented Node numbers, not a workerd bound.

The plain text is kept until the R2 mirror is written, so it stays live across the awaited fenced D1 batch. That removes a second serialization and does not by itself show a lower end-to-end persistence peak. A map entry whose value is `undefined`, a function or a symbol is omitted, and a non-finite number is stored as `null`, which is what `JSON.stringify` already did. If that fast path cannot reproduce the plain document, the encoder retries from `JSON.parse` of that text and the round-trip guard still applies. `tests/prediction-queue-budget.mjs` compares the stored `dict1` bytes of a queue that contains both with the bytes of the previous parse-first encoder, and checks the plain mirror and a stale-head refusal.

Single-statement SQL projection, assessed and not implemented. The 26 M to about 15 M character reduction is large enough to stay a candidate. `queueFilmProjection` keeps the queue fields and `shows[].start`; `policyExcludedPresentedFilm` also reads title, original title, aliases, genres, genre ids, overview or synopsis, year, runtime and categories, and the catalog read still throws `discovery_unavailable` when `canonicalIdentity` or `tmdbId` disagrees with the row. On this fixture shape one film's payload is 1,966 characters and the fields those two readers use are 1,080, of which the overview is 600, so extracting them in the same `SELECT ... ORDER BY film_id` would still return on the order of 15 million characters for 13,500 films against about 26 million of payload. That select stays one snapshot statement (ADR 0147); it does not need keyset paging, and keyset paging stays behind an owner gate. It is not implemented: the policy verdict stays in JavaScript, and a change has to prove sqlite `json_extract` types and the mismatch throw before it can replace the payload parse. No-change remains the current behavior.

## Addendum 6: single-statement SQL projection checked, and not adopted (29 Nov 2026)

Command: `node --expose-gc scripts/prediction-catalog-extract-check.mjs`. Production `readCatalog` is not changed. The script wraps `DiscoveryAuthority.routeRead` in this process only, and only for `discovered-films.json`, then runs the real `queue/reconcile`. Both modes use one fixture: 13,500 films, the live-set `rich()` shape, one show clock, the admission policy loaded. Samples are heapUsed + external in MiB at projection calls 1, 1,501, … after `gc()`. The maximum below is the largest of those samples, not a measured total peak and not a workerd bound.

| mode | base | 1 | 1,501 | 3,001 | 4,501 | 6,001 | 7,501 | 9,001 | 10,501 | 12,001 | largest sample |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| payload parse | 16 | 43 | 41 | 39 | 37 | 35 | 33 | 31 | 30 | 28 | 43 |
| SQL extract | 22 | 39 | 39 | 40 | 41 | 42 | 43 | 44 | 44 | 46 | 46 |

The persisted queues match, including order: 13,500 pending, programme `p1`. The extract's largest sample is higher. The rows of the extract stay live for the whole loop; the payload parse releases each payload string. The path is not in `readCatalog`.

On 40 films the extract matches `queueFilmProjection` and `policyExcludedPresentedFilm` of the full payload, including a null overview, a missing `aliases` key and a boolean `catalogOnly`. 2 films are excluded and 38 admitted; `tmdb_17` (Documentary) is excluded and `tmdb_1` is admitted. Before the reader runs, film `tmdb_4` has column identity `tmdb:4` and payload identity `nope`. The reader then answers 502 `discovery_unavailable`. A payload of `{` makes `json_valid` return 0, and `json_type`, `json_extract` and the full extract statement each raise `malformed JSON` (`json_type` fails before `json_each`). That reconcile answers 502 with the SQLite text, which is not `discovery_unavailable`. Keyset paging was not added.

## Addendum 7: published-generation envelope start (29 Nov 2026)

Command: `FILMS=13500 node --expose-gc scripts/prediction-published-start.mjs`. The harness calls `PublishedEpg.publishGeneration` on the flow-world D1 after setting `published_epg_authority.mode` to `d1`. The programme is that generation, not a stub of `currentGeneration` and not a relabelled `programme.json`. Catalogue is 13,500 `discovery_admission` rows. Each published film has one show: even indexes start at the measurement clock (hot: inside the past-72h / future-24h window), odd indexes start 48 hours later (cold). The watchlist published with the generation is the first 400 films. The derived view index has no stored predictions, and `PredictionRecoveryIntent` is not loaded in this world, so the recovery overlay stays empty. Those two distributions are not represented here.

Three envelope starts, each released with `complete` / `external_termination` before the next:

| start | task | manifest | programme | queue generation | refresh rounds | pending | hot | cold | queue chars | heap before / after |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| first on p1 | task00 | 5 | p1 | 1 | 1 | 13500 | 6750 | 6750 | 500218 dict1 | 19 / 23 |
| current queue, same p1 | task15 | 5 | p1 | 1 | 0 | 13500 | 6750 | 6750 | 500218 dict1 | 23 / 24 |
| after publishing p2 with `expectedProgrammeRunId` of p1 | task30 | 7 | p2 | 2 | 1 | 13500 | 6750 | 6750 | 500218 dict1 | 24 / 22 |

The queue is read back with `PredictionD1.openQueue`, so the lists are film ids, not `dict1` references. Pending is 13,500, hot and cold are disjoint and cover it, and `programmeRunId` is the published run. The timing line does not carry the created run id (it records `body.runId`, which a start does not send); the line asserted is the one that call appended, and the run id is the answer. The run row's `sourceRevision` and `sourceHash` equal the auxiliary source head, and each selected film id is in the pending list and in the source map. The MCP part reader returns the profile, the contract and the film parts, and those films equal the stored manifest in order, with the same epoch. The current-queue start leaves queue generation at 1 and does not insert into `prediction_queue`. The rollover moves it to 2.

At the fenced `INSERT INTO prediction_queue` the process still holds the plain document. The script asserts exactly two such batches: the first start and the rollover. Samples of heapUsed+external, MiB, in that one process: first write natural 56, after `gc()` 31, after the batch and `gc()` 30 (16 statements); rollover write natural 88, after `gc()` 44, after the batch and `gc()` 43. The second sample sits on whatever the first publish and start left in the process. These are sample readings, not a total peak and not a workerd bound.

A same-key pair (`task45`, manifest 7, both calls together) after the rollover lease was released created one run. A `start_pending` answer is repeated, at most four times, until both answers are envelopes. Both envelopes have the same run id, epoch, manifest hash and part list, and that manifest and source read back. Queue generation stays 2, and the pair does not insert into `prediction_queue`.

`tests/prediction-queue-budget.mjs` section 11: `priority` has a non-enumerable `toJSON` that returns a different map (one film's `rank` is 9). `JSON.stringify` uses that map and `Object.entries` does not, so the fast path fails the round-trip guard. During the write, `JSON.parse` of that exact plain text runs once, and the stored `dict1` bytes equal the parse-first encoder. An own-property `$queueEncoding: undefined` is outside this compatibility claim: `JSON.stringify` omits it, and the previous encoder never saw it. The test does not treat a budget refusal of that input as required behavior. An ordinary over-cap refusal remains in the earlier sections.

Not in this run: the three interruption and replay points, a seeded recovery overlay, a non-empty derived index, and any production start. The production OOM after the catalog projection is not explained by these samples.

## Addendum 8: task45 start on 29 Nov 2026, 22:42–22:47 UTC (30 Nov 2026)

Bounded read of the Worker `iptv` logs and two `SELECT` statements. The second statement returns three counts. No write, no Task change, no lease change. The invocation is the one recorded on the card: task45, reported run `63206c39-0827-4f7d-a1ac-bcc75610738b`, 22:42:51–22:46:36 UTC (23:42:51–23:46:36 Madrid).

The deployment current at 22:44 UTC was `7f2e22d4-8174-456c-9df6-81e2a272ddd9`, created 22:27:01 UTC. The next deployment is 22:56:56 UTC.

One log line at 22:44:04.186 UTC, `POST /mcp`, request `5026b094a87fb8d3f8cc9a9eaccd1eca`, says `Worker exceeded memory limit.` That request has no `prediction_step_timing` line, so its wall time, CPU and the statement it was in are not in the logs. It is a confirmed memory-limit kill. It does not by itself say which object was largest.

A later `batch_start` timing line ends at 22:44:31.971 UTC: HTTP 200, wall 10,997 ms, `refreshRounds` 0, `startPending` 1, `joined` 1, no stages. That start did not refresh the queue and did not reach `manifest_ready`. It is a same-key join that answered `start_pending`, not a generation rollover. The queue refresh at 22:43:54.601 UTC named on the card is earlier than this line and is not this request.

Manifest reads of the reported run then follow, each about 350–380 ms and 3 D1 calls: 409 from 22:44:39 through 22:46:14 UTC, then 404 at 22:46:20 UTC. D1, two `SELECT` statements, `rows_written` 0. The first reads the run row and returns null (`rows_read` 0). The second returns the three counts in one statement: `prediction_run`, `prediction_run_source_head` and `prediction_run_manifest` are each 0 for that run id. The run the caller read does not exist, which is `unknown_run`. Whether the killed request had already committed a lease is not visible now: a later run can replace the lease, and that table was not read.

Still unknown: the allocation that crossed the limit, and whether the 22:43:54 queue refresh shared the killed request. The next evidence that would decide the allocation is a trace of that request id with its CPU and the last completed stage, if the platform still holds it. The offline boundaries in `tests/prediction-published-interruption.mjs` pause the start on the run insert and on the manifest insert, so the lease stays. While that insert is still paused, the same owner reads `manifest_pending`. Expiry of the runner lease and of the writer lease (the dead handler is no longer in the call) then lets the next task take a new epoch and a ready manifest. The paused insert, released afterwards, does not become a ready start, does not store the abandoned manifest and does not release the new lease. A held stage drains on the next start without a refresh round; that successor run binds its source revision and hash and records the drained film once. A recovery intent keeps one current film outstanding while the same forecast on another film does not. None of this reproduces the memory limit. The trace of request `5026b094a87fb8d3f8cc9a9eaccd1eca` is not in the events view, so CPU and the last stage stay unknown.

## Addendum 9: stage entry and exit lines (30 Nov 2026)

A killed start still emits no `prediction_step_timing` line. Each named stage of a timed step now logs `prediction_stage_boundary` with `edge` `entry` before the work and `exit` only after that work returns. The fields are `stage`, `requestId`, and `runId` and `epoch` once the start has them. `run_save` and `stage_drain` are included. A pause on the run insert leaves `persist` and `run_save` entered and without an exit; after the insert returns, every entered stage has one exit, in order, and `run_save` carries the run id and epoch. A labelled Task start (MCP, `taskId`, envelope) carries that run id and epoch on the preflight entry, before the refresh. `start_claim` and `claim_convert` log boundaries and are not added to the timing-summary stage list. A thrown `start_claim` logs entry and no exit (`tests/prediction-step-timing.mjs`). The application `requestId` on these lines is not the platform id of an `exceededMemory` log. The line is not a reproduction of the memory limit and is not retained if the platform drops logs. The allocation that crossed the limit on 29 Nov remains unknown.
