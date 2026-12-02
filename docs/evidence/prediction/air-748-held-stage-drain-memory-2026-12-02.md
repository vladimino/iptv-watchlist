# AIR-748 held-stage drain: live set and repeated reads of a start that finds a non-empty stage

Date: 2 Dec 2026 (UTC). Scope: bounded L0 reads (the Worker telemetry and two `SELECT` statements, recorded on the Trello card and summarized here without request or run identifiers), two read-only MCP reads (`epg_status`, `prediction_queue_overview`), and offline measurement and tests of the real Worker code over a sqlite D1 stand-in and an in-memory R2. No production write, Task, flag, lease or held-row action. Fix: `drainBatchStage` in `src/enrichment.js`. Probe: `scripts/prediction-held-drain-probe.mjs`. Regression: `tests/prediction-held-drain-reads.mjs`.

## What this does and does not establish

- **Observed in production (L0):** nine `Worker exceeded memory limit` kills of `POST /mcp` in one window (10:00-12:30 UTC), one deployed version. Joined through the platform invocation metadata, eight had a `stage_drain` boundary entry and no exit after `run_save` had exited; none of those eight reached a confirmed manifest. The ninth had an unclosed `persist` entry after the refresh and preflight and is a different mechanism (not addressed here). The stage held 7 rows, 38,020 bytes, one holder run, unchanged since the morning, below the contract cap (10 items, 57,344 bytes).
- **Observed offline (this report):** the drain's live set and read counts, before and after the change, on a fixture of production count shape.
- **Not established:** the exact allocation that crossed the workerd limit in production. Node `heapUsed + external` is not the isolate's memory, and the sqlite stand-in and the in-memory R2 are part of every figure. The link between the eight kills and the mechanism below is by code path and by the offline live set; it is **not** a reproduction of the kill. The platform log cannot separate the row loop from the final queue settlement: the settlement runs inside the `stage_drain` window under `atStage('queue_refresh')`, which writes no boundary line of its own.

## Mechanism found offline

A start that finds a held stage runs `drainBatchStage` after `run_save`, inside the same request that still holds the programme, the queue and the selection of its own preflight (`pre` in `batchPersistRun`). Before the change the drain:

1. decoded the stored queue (`loadJSON(predictionQueueKey)`) once and kept it for the whole drain, although it reads only `priority[id].hot` from it;
2. decoded the programme (`loadJSON('programme.json')`) once and kept it;
3. saved the run twice per held film (`savePredictionRun`), and every save ran `diagnosticCheckpoint`, which decoded the whole stored queue again to take two counters (`priorityCount`, `coldRemaining`): 14 full decodes for 7 rows;
4. built a sorted copy of the whole programme film list per held film (`readFilmsById` -> `eligibleEnrichmentFilms`);
5. ended with the queue settlement (`currentPredictionQueue`, then `mutatePredictionQueue`): another full queue decode, a deep copy, the mutation and the encoding, on top of items 1 and 2 and of the preflight copies, and reloaded the programme a second time.

Call stacks of the repeated queue reads inside the drain were captured with an offline stack probe (7 rows: 16 `SELECT chunk_text ... FROM prediction_queue` statements: 1 drain, 14 `diagnosticCheckpoint` via `savePredictionRun`, 1 settlement). The stage itself is small; the cost is in what the drain re-reads, not in the staged rows.

## Change

- The start passes its own `report` and `queue` to the drain. The drain reuses the held programme while the published generation pointer still names its run (`reusableProgramme`: one cheap marker read); otherwise it reads the current programme once. The same `report` serves the rows and the final settlement. The held queue (read under the lease a few seconds earlier) supplies the informational `hot`/`cold` selection kind of a drained row.
- `diagnosticCheckpoint` takes the two queue counters from a hint the drain names (`QUEUE_COUNTS_HINT`) instead of decoding the stored queue; the hint is dropped after a retry record is written (a retry changes the queue), so later saves read the stored queue as before. Without a hint (every other caller) nothing changes.
- `readFilmsById` accepts the watchlist map of its report; the drain builds it once.

Unchanged: the atomic prediction-plus-stage settlement (film, digest, holder), idempotency, eligibility, the immutable ready manifest, source binding (revision and hash), owner/epoch/lease/writer fences, recovery intents, the queue-generation guard and the final queue settlement itself. No limit, TTL, retry count or delay was changed, and no held row is dropped or narrowed.

## Measurement

Command: `node --expose-gc scripts/prediction-held-drain-probe.mjs --mode forced|natural|alloc --held 7|0 [--films 900 --programme-films 7100]` (defaults). Fixture: D1 prediction and auxiliary authority, 900 admitted catalog films plus a published programme document of 7,100 films with 6 showings each (distinct ids, as production's watchlist films are), so the queue holds about 8,000 pending films (production: 7,971 pending, hot 500, cold 7,471 in `prediction_queue_overview`; the coverage window total there was 7,104, and the production programme document's own size was not measured). A first labelled start of 7 films, 7 of its items held through `batch/hold`, the run completed; the second labelled start is measured. `--held 0` is the control with the same history and an empty stage. `forced` runs `gc()` at every stage boundary line and every D1 statement / R2 get / R2 put (the retained set); `natural` does not; `alloc` is V8's sampling heap profiler (allocated volume, including collected objects). Node 22, one 4-core container, one run per cell, base `main` bd968f6 against this change. MiB of `heapUsed + external`.

| | before | after |
| --- | --- | --- |
| retained set at drain entry | 66 | 65.9 |
| highest retained set inside `stage_drain` | **118** | **73.7** |
| highest retained set in any other stage of the same start | 89.2 | 89.2 |
| control start (empty stage), highest of all stages | 89.9 | 89.0 |
| whole-queue decodes inside the drain (7 rows) | 16 | 1 |
| programme reads inside the drain | 2 | 0 |
| R2 / D1 calls of the whole start | 203 / 317 | 195 / 302 |
| allocated volume of the whole start (sampling profiler) | 387.7 | 229.6 |
| highest `stage_drain` sample, natural GC | 185.9 | 136.8 |

Before the change the drain was the highest stage of the start, and the maximum sat at the final queue write (the settlement), with about 25 MiB more retained during the whole row loop than at entry; after it, the drain is below the start's own non-drain peak and its row loop stays at the entry level. The control start is unchanged. The staged rows are drained and settled in both cases (7 committed, 0 dropped, stage empty, source revision and hash bound to the run).

Withdrawn: a first fixture gave programme films the ids of catalog films, which the queue then listed twice (and put a duplicate film in the manifest); its numbers (a highest retained set of 128.6 MiB before and 83.2 MiB after, at 13,850 catalog films) are not used.

## Tests

`tests/prediction-held-drain-reads.mjs` (core, call counts): on the published-generation world, 2 and 3 held rows each cost exactly one queue read inside the drain (the settlement) and no programme read; every held film is drained, leaves the queue and is the run's `created` result, and the diagnostics row carries the queue counters of the held queue; a held row with an invalid prediction records its retry, is dropped, and later saves read the changed queue again; with no published-generation pointer the drain reads the current programme once and the settlement reuses it. On the previous code the first block fails (6 queue reads and 2 programme reads for 2 rows). The AIR-630 interruption, replay and fencing tests (`prediction-published-interruption`, `prediction-aux-worker`, `prediction-batch-start-keyed`, `prediction-step-timing`, `prediction-task-id`) pass unchanged.

## Still open

- Production confirmation: the first natural start that finds a non-empty stage after delivery (no `exceededMemory` at that request, the held rows committed or kept for the ordinary recovery, a ready manifest, new predictions). Until then this is an offline result.
- The settlement's own queue write (decode, deep copy, encode) is unchanged and still the largest transient of a drain; normal starts do the same in `persist`.
- The first (`persist`) kill of the window, every other memory kill, per-row `readFilmState` (read twice per held row) and the source revisions the drain rewrites per added film are not changed here.
