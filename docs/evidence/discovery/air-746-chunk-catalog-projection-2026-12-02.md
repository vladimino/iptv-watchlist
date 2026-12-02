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
- A Film is read in full (`hydrateCatalogFilms`) before it is touched in the cheap pass, passed to the admission gate or used as the base of a rewritten record: one statement for the cheap pass and the Films the index matches by title, one statement for a Film that the search finds later.
- `readAdmissionRecords` is that read: the stored record of the named current admissions with the identity check of the whole-catalog read, and no authority or fence read. The chunk holds the lease and every write it makes is fenced by the lease and the generation. A Film the index knows and the read does not return stops the chunk with the typed `discovery_fence`.
- The gate, `touchCanonicalFilm` and `catalogFilmFromDetail` refuse a projected Film, so a record built from a projection cannot be written.
- A catalog that is not a projection (the R2 document path) is used as it is.

## 5. Results

**Same results.** `scripts/discovery-chunk-d1-profile.mjs --sig` over six chunks at production scale, on one saved fixture, persists the same 12,498 decisions, 13,488 admissions (whole payloads) and 8,000 show assignments before and after (identical normalized state, identical hash). The comparison run uses `--full-objects`. `tests/discovery-chunk-catalog-projection.mjs` proves the same on every path a candidate takes (an index title match, a search hit on a Film already in the catalog, a new Film), and checks the projection, the typed fence and the refusals. Four mutations of `src/discovery.js` (hydration not stored, no cheap-pass read, no read before the gate, a field dropped from the projection) each fail it.

**Cost.** One statement for the cheap pass, plus one for each Film that the search finds in the catalog: nine statements on a chunk of about 530 in the stand-in, where all eight candidates hit an existing Film (the worst case). A first version used the fenced by-id reader `readAdmissionsById`; it costs six statements per call and was replaced.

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
- The workerd runs used the production bundle with the TMDB base URL replaced by a local stub; the data is synthetic.
- Production acceptance is natural: the Discovery Workflow's runs on the delivered version, compared with the 23 kills of section 1 over a comparable load window. One run without a kill proves nothing.
