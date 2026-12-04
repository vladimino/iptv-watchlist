# AIR-746: the Discovery chunk reads a projection of the catalog (2 December 2026)

Card: [AIR-746](https://trello.com/c/T0iX71Sf). Follow-up of [AIR-744](air-744-interrupted-oom-2026-11-30.md) and of the first chunk-memory work ([AIR-342](air-342-chunk-memory-2026-11-04.md), which measured the R2 path).
All times are UTC. Aggregates only: no titles, film ids, payloads or credentials.

**What was done.**
- Read-only: Workflow history and Workers Observability of the Worker `iptv`, the operational pipeline status, and three aggregate `SELECT`s on the production D1 (counts and byte sizes, `rows_written` 0).
- Offline: the Worker's own sources and its built bundle, on a synthetic generation of the production shape.
- Nothing was run in production: no chunk, retry, lease reset, flag, Task or write.

**Verdict.**
- The paged chunk materialized the whole catalog (13,488 Films, 41.5 MB of live objects) on every chunk to use their titles and to read a few Films.
- It now reads a projection of the catalog and the stored record of a Film only when it touches, gates or rewrites that Film.
- On the production-shaped data the steady chunk's live heap peaks at 46 MB instead of 65 MB, and in workerd the highest `used` heap falls from 99.8 MB to 67.3 MB at the same throughput.
- The persisted results of the chunks are identical.
- Two other phases of the chunk remain (below). The production acceptance is not established by this report.

## 1. What production showed (read-only)

On 2 December 2026 the programme run that started at 16:11 UTC was killed by `Worker exceeded memory limit` again and again:
- In the Workflow instances that ran 16:27–18:17 UTC, 23 attempts were killed. 16 of them ended 0–5 s after their start, among them the light steps `plan`, `progress` and `owner`; 7 ended in the middle of a chunk after 42–54 s.
- Between 18:17 and 19:18 UTC about 15 more attempts were killed in the next three instances. After a kill, the platform's retry of the chunk answers `busy` while the dead hop's lease is live. That is handled in the Trello card AIR-751 and not here.

A light step that dies in its first seconds did not allocate what killed it: the isolate was already close to its limit when the step began.

Production D1 aggregates of the same day (`rows_written` 0):

| Table | Rows | Payload |
| --- | --- | --- |
| `discovery_admission`, state `current` (the catalog) | 13,488 | 32.28 MB UTF-8, 2,392 bytes on average, 6,853 at most; 24.2M characters; no payload over 8 KB |
| `discovery_observation`, residence `active` | 13,916 | 17.06 MB, 1,226 bytes on average, 3,062 at most; 12.2M characters |
| `discovery_observation`, residence `archive` | 83,771 | 91.1 MB (not read by a chunk) |
| `discovery_observation_show` of the active rows | 25,883 (1.86 per observation, at most 64) | |

The status of that evening reported about 1,500 to 1,700 observations without a decision (`remaining`); the generated ledger leaves 1,466.

## 2. Method

`scripts/discovery-chunk-d1-profile.mjs` builds a generation of that shape in a sqlite D1 stand-in and an in-memory R2, loads `src/*.js` into one `vm` context (the way a Workflow instance runs its steps in one isolate) and runs `advanceDiscovery` chunk after chunk, with a TMDB stub. Its defaults are the numbers of section 1 (`--stats` prints the average bytes and characters of the generated catalog and ledger: 2,382 bytes and 1,804 characters per Film, 1,221 bytes and 879 characters per observation, 1.86 shows).
`scripts/discovery-chunk-workerd.mjs` runs the real Workflow in local workerd on the same fixture and reads the isolate's heap through the inspector.

Two properties of the stand-in were found and removed from the figures:
- It answers a large `SELECT` through the sqlite CLI as text and keeps the last answer until the next statement. A catalog read therefore looked like 63 MB that stayed alive. A trivial statement released it. `--flush` does that before every statement, and `--ondemand` serves the catalog rows as D1 does (a string per row, created per call).
- An earlier synthetic catalog was 50% heavier than production (3,795 bytes per Film); the figures below use the calibrated one.

## 3. Where the chunk's memory went (live heap, forced collection before every D1 statement)

| Phase of a steady chunk | Before | After |
| --- | --- | --- |
| start | 17–19 MB | 17–19 MB |
| observation and show pages | 45 MB | 45 MB |
| catalog | **60–65 MB** (+42) | **23–28 MB** (+4 to +8) |
| end | 20 MB | 20 MB |
| highest | **64.6–64.7 MB** | **45.5–46.6 MB** |

- The first chunk of a generation (the slot replay of the generation's verified observations) peaks at 75 MB in its observation phase, before and after. The change does not touch it.
- The heap after a chunk returns to 17–20 MB and grows by 0.1 MB or less per chunk: no live data is kept between steps.

## 4. The change

Everything in `src/discovery.js` and `src/discovery-authority.js`, with no new storage, protocol, authority or flag.
- The chunk reads the catalog with the existing `project` option of the catalog read. The projection holds the fields the alias index, the scorer and competitor rows and the legacy alias scan read (`id`, `tmdbId`, `canonicalIdentity`, `title`, `original`, `aliases`, `year`, `runtime`, `movieTitles`). It carries a mark that is neither enumerated nor serialized.
- A Film is read in full (`hydrateCatalogFilms`) before it is touched in the cheap pass, passed to the admission gate or used as the base of a rewritten record: one statement for the cheap pass and for the Films the alias index matches by title (the candidates the chunk will score), and one statement for a Film that the search finds later or that the legacy alias scan revalidates. A read takes at most 80 ids, so a larger set takes one statement per 80.
- `readAdmissionRecords` is that read: the stored record of the named current admissions with the identity check of the whole-catalog read, and the fence of the writes in the same statement. The statement returns `lease_ok` (the lease row names the chunk's lease and has not expired, the check of `fence()`) and `gate_ok` (authority `d1`/`open`, the programme of the lease and no catalog load in progress, the gate `ADMISSION_FENCE_SQL` of every admission write). A lost lease is the typed `discovery_lease`, a moved gate or a Film that the read does not return is the typed `discovery_fence`; the chunk's existing fence revalidation then retries within seconds. No authority or transfer statement is read apart from that.
- The gate, `touchCanonicalFilm` and `catalogFilmFromDetail` refuse a projected Film, so a record built from a projection cannot be written.
- A catalog that is not a projection (the R2 document path) is used as it is.

**Why that read is a sufficient fence** (the reading of `src/discovery-authority.js`, and the tests that exercise it):
- Every writer of `discovery_admission` (`upsertAdmissions`, `replaceCatalog`, `supersedeAdmissions`, `applyPosters`, `ownerPolicyExclude`) fences on `fence()`: its statement succeeds only while the one `discovery_lease` row names its own lease id and has not expired. A lease id never returns to that row once another holder took it. A chunk whose lease is current at its write has therefore seen no other writer of the Worker since it took the lease, and an admission write is refused for any other holder.
- The generation that `upsertAdmissions` fences on is read when the write starts, not when the projection was read. That is correct for a write (the generation serializes the writers; the lease is the exclusivity), and it is why the read in full carries the lease and gate checks itself: a read after a lost lease, a catalog load or a held authority is refused at the read, not only at the write.
- Nothing a chunk derives from a mixed read can be persisted: every persisted effect (admissions, decisions, assignments, continuation) is a lease-fenced write, and a lost lease refuses it with the typed outcome. The window that remains, between the read in full and the write, is the window the whole-catalog read at the start of a chunk had before, now shorter.
- A writer outside the Worker's rules (an owner SQL operation, authority revert) is an owner-gated production operation; the chunk's writes still need `mode='d1'` and `cutover='open'`, and the read in full needs the same gate.

`tests/discovery-chunk-catalog-projection.mjs` exercises it: each of four writers refuses a holder that is not the lease row's and writes nothing (admissions and generation unchanged); the read refuses a lost lease, an expired lease, a catalog load, a held authority, another programme and a vanished Film with the typed code; and a real chunk interrupted before the read in full (a Film gone, a lease lost, a catalog load, a held authority) or before the write (a lease lost, a held authority) ends typed (the revalidating `fence` `partial`, the lease error, or the unavailable error of a held authority) and persists no admission and no decision. A record replaced before the read in full is not reverted to the projection's snapshot. Seven mutations of the two source files (the iterator bug of the first read, the gate or the lease ignored by the read, a vanished Film skipped, hydration not stored, no cheap-pass read, no read before the gate, a field dropped from the projection) each fail it.

## 5. Results

**Same results.** `scripts/discovery-chunk-d1-profile.mjs --sig` over six chunks at production scale, on one saved fixture, persists the same 12,498 decisions, 13,488 admissions (whole payloads) and 8,000 show assignments before and after (identical normalized state, identical hash). The comparison run uses `--full-objects`. `tests/discovery-chunk-catalog-projection.mjs` proves the same on every path a candidate takes (an index title match, a search hit on a Film already in the catalog, a new Film), and checks the projection, the typed fence and the refusals.

**Cost.** One statement for the cheap pass and the Films the index matches by title (one more per 80 ids), one for each Film that the search finds in the catalog (at most one per candidate, and a chunk makes at most 16 TMDB calls, so at most eight) and one for each legacy alias revalidation (at most four): about 1 + ⌈ids/80⌉ + 8 + 4 statements in the worst case. Measured on the production-shaped fixture, where every one of the eight candidates hits a Film that is already in the catalog (the worst case for the search path) and the title matches are none: nine statements more on a chunk of about 425 (434 against 425 and 445 against 436 in the stand-in's own counter), 2%. A first version used the fenced by-id reader `readAdmissionsById`, which costs six statements per call; the review of that version also found that the first read did not name the title matches (a `flatMap` over a `Map` iterator), which is fixed and has a test.

**Real workerd** (local, no memory limit; the fixture of the steady chunk; 90 s; both builds on the same fixture):

| | Before | After |
| --- | --- | --- |
| fresh isolate, `used` | 23.0 MB | 22.9 MB |
| highest `used` | **99.8 MB** | **67.3 MB** |
| highest `committed` | 227 MB | 188 MB |
| TMDB calls in 90 s | 238 | 240 |

An earlier run of the same comparison (120 s) gave a highest `used` of 97 MB before and 67.5 MB after, and between the chunks about 75 MB before and 42–48 MB after.

## 6. Limits

- Node's heap is not workerd's isolate, and local workerd enforces no memory limit. `used` includes garbage V8 has not collected; `committed` is the reserved heap. Which of the two the platform counts when it kills an attempt is not established, and the production telemetry gives no peak.
- The smallest `--max-old-space-size` a run completes in is not a result of this change. On the stand-in it is set by the text pipeline that reads the observation pages. An earlier reading of 72 against 80 MB belonged to the heavy replay chunk.
- Two phases are not changed: the observation and show pages (45 MB in a steady chunk) and the slot replay of the first chunks of a generation (75 MB). They are the next measured contributors.
- Update of 4 December 2026: the production acceptance of this change failed, and the "observation and show pages" and the 75 MB of the first chunk were one read, the whole ledger that `readLedger` materialized and the chunk dropped. See [the follow-up report](air-746-ledger-descriptor-and-catalog-sql-projection-2026-12-04.md) (it also measures what a forced collection hides).
- The workerd runs used the production bundle with the TMDB base URL replaced by a local stub; the data is synthetic.
- Production acceptance is natural, over the window of section 7. One run without a kill proves nothing.

## 7. The natural observation window (proposed; to be confirmed with the card's coordinator)

The baseline is the Workflow history of the programme run of 2 December 2026 (instances 0 to 10, read-only, up to about 20:40 UTC; the last hour is partial). A "real chunk" is a `chunk-*` step whose last attempt succeeded and ran 20 s or more (a `busy` answer or a refused chunk is not one). A killed attempt is one that ended with `Worker exceeded memory limit`.

| Hour (UTC) | Real chunks | Killed `chunk` attempts | Killed light-step attempts (`plan`, `progress`, `owner`, `recovery-bound`) |
| --- | --- | --- | --- |
| 16 | 24 | 5 | 1 |
| 17 | 8 | 6 | 1 |
| 18 | 22 | 9 | 8 |
| 19 | 18 | 5 | 4 |
| 20 (partial) | 4 | 1 | 0 |

The 17:00 hour holds the 32-minute wait after a kill (the card for that is separate), which is why it has 8 real chunks.

- **Window.** Six consecutive full hours of the Discovery Workflow on the delivered version, of which the first include the first chunks of a newly published generation (the slot replay, about 75 MB, is not changed by this PR), followed by the steady hours. The window starts at the first Workflow instance created by the delivered Worker version.
- **Useful progress.** In every full hour of the window the real chunks are not fewer than 18 (the baseline's full hours without an idle outage were 18 to 24), and `lastUsefulProgressAt` of the operational status advances in every full hour.
- **Memory.** Killed `chunk` attempts per full hour are below the baseline's 5 to 9 in every hour; the killed light-step attempts are reported next to them, because a step that dies in its first seconds shows an isolate that is already near its limit. The slot replay hours and the steady hours are reported separately.
- **Meaning of the result.** The observation page phase and the slot replay remain as contributors. A window that shows fewer kills but not none establishes this change's effect and keeps the card open for the next contributor; a window without any kill on `chunk` steps and without a killed light step is the card's acceptance. One quiet hour proves nothing.
- The numbers above are read from the baseline, not chosen: they are for the coordinator to confirm or change before the delivery is accepted.
