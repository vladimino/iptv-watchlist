# EPG publication and availability

The active programme is a **published-generation projection**, not an append-only lifetime schedule. Accepted [ADR 0135](../adr/0135-epg-priority-discovery-pause.md) gives this publication priority over new Discovery admission until the generation is handed off. The pause is live in production; [ADR 0175](../adr/0175-epg-priority-holds-until-run-complete.md) (Accepted; code delivered by [AIR-539](https://trello.com/c/2eYDrWBS), migration `0026` applied to production on 19 Nov 2026 under a separate owner GO) moves its release from the pointer switch to a durable completion certificate, drawn below as the last step. Sources: [EPG publication ADR](../adr/0008-atomic-epg-publication.md), [Film/Person availability contract](../reference/domain/film-person.md), [discovery reference](../reference/domain/candidate-discovery.md), and [Worker routing](../../src/worker.js).

```mermaid
flowchart TD
    source["Configured EPG XML source"]
    parse["Authorized sync: parse broadcasts and match shows"]
    staging["Stage the generation:<br/>immutable discovery ledger in R2,<br/>staging payload; the run moves to stage seal"]
    seal["Bounded seal steps (about 30 s each):<br/>ledger rows and cursor in one D1 batch,<br/>archive, then the catalog difference"]
    pointer[("Published generation pointer:<br/>D1 published_epg_authority (d1 / open);<br/>R2 pointer is a compatibility mirror")]
    readers["Programme / film page / availability readers"]
    window["Availability projection:<br/>past 72h, future 24h for hot"]
    ensure["Hourly ensure: R2 mirrors"]
    finish["finalize, queue and stage complete:<br/>one fenced D1 batch (checkpoint, certificate)"]
    certificate[("D1 certificate finalized_run_id:<br/>one fenced batch, then Discovery admitted")]
    repair["Hourly ensure certifyComplete:<br/>certify-only repair, no new publication"]
    previous["Prior published generation remains readable"]
    stale{"Writer still owns pinned generation?"}
    update["Apply generation-scoped catalogue/decision update"]
    reject["Abort stale update without touching newer generation"]
    source --> parse --> staging --> seal --> pointer
    pointer --> readers --> window
    pointer --> ensure
    pointer --> finish --> certificate
    ensure -.->|complete but not certified| repair --> certificate
    seal -.->|until pointer switch| previous
    pointer --> stale
    stale -->|yes| update
    stale -->|no| reject
```

## The run checkpoint in D1 ([ADR 0185](../adr/0185-epg-checkpoint-d1-authority.md) and [ADR 0199](../adr/0199-retire-the-epg-checkpoint-r2-arm.md); D1-authoritative since 21 Nov 2026)

The run checkpoint `sync.json` and the ingest status `watchlist-ingest.json` are D1 rows behind their own marker, `d1` / `open` / generation 2 since the controlled cutover of 21 Nov 2026 ([evidence](../evidence/d1-migration/air-551-checkpoint-cutover-2026-11-21.md)); the first natural run on D1 (22 Nov 2026) is accepted ([evidence](../evidence/d1-migration/air-551-h5-natural-run-2026-11-22.md)). Every step saves through one fenced batch; the R2 objects are a frozen image that is neither read nor written, and production fails closed (never R2) when the marker is not `d1`.

```mermaid
flowchart TD
    step["EPG step holding the step lease"]
    batch["One D1 batch per save:<br/>1 authority fence (d1, open, generation)<br/>2 step fence (mode revision, live lease)<br/>3 run compare-and-swap (run_id, revision)<br/>4 body and changed film rows"]
    run[("D1 checkpoint:<br/>run row, body chunks, film rows")]
    ingest[("D1 ingest status")]
    done["completeRun, the only completion route:<br/>queue attempted, then one batch:<br/>stage complete, film rows removed,<br/>certificate, pause clear"]
    cert[("published_epg_authority:<br/>finalized_run_id")]
    flush["Event flushes after the batch"]
    r2["R2 sync.json and watchlist-ingest.json:<br/>frozen image, unread and unwritten"]
    step --> batch --> run
    batch -.->|"run creation also records ingest success"| ingest
    run --> done --> cert
    done --> flush
    r2 ~~~ step
```

A save is refused, and writes nothing, when the authority generation, the step lease, the run revision or the stage order does not match; a run can reach `complete` only through the one completion operation, which both the seal route and the single-call route use, so the order queue attempted, then complete, then certificate holds on every route. Completion, certificate and pause clear are one batch; the certificate update is conditional so a non-matching certificate still lets the run complete and the hourly repair certifies it. A marker that is not `d1` (`r2`, tables absent, unreadable) is closed: the checkpoint routes answer `epg_checkpoint_unavailable` and nothing falls back to R2. Recovery is roll-forward in D1, not an export to the R2 objects.

Prediction scoring does not read this publication as permission to run. Hot and cold order use a completed snapshot of these shows, or last-known completed priority for 36 hours, and an unsealed generation does not block the prediction queue ([ADR 0154](../adr/0154-prediction-eligibility-independent-of-epg.md)).

## Film availability lifecycle

On the published shows a film is, at every instant, in one of three states ([ADR 0114](../adr/0114-film-availability-lifecycle.md), [reference](../reference/domain/film-availability.md)). The state is a **snapshot recomputed from the shows** at each instant and is never stored, so any of the three can be the first one seen; the diagram lists the transitions time or a new generation can cause. A repeat or a show on air never changes `available` while a ready recording exists. A ready archive outranks live and future; a show on air is not an archive until it ends; `soon` turns `available` at the show's effective end (the EPG end, else start plus the film runtime; a schedule-based calculation, not a provider probe).

```mermaid
stateDiagram-v2
    unavailable --> soon: a show starts within 24 h or is on air
    soon --> available: the effective end of the show passes
    soon --> unavailable: the candidate shows are gone without an archive
    available --> unavailable: 72 h after the start of the last ready show
    available --> soon: the last archive expires while a repeat is on air or starts within 24 h
    unavailable --> available: a published generation brings a show that already ended
```

The 72-hour catch-up and the rolling 24 hours are the existing [EPG horizons](../reference/domain/epg-horizons.md); the 168-hour retention is storage only.

The publication pointer changes **after** the complete generation exists, and with D1-authoritative discovery after its ledger is sealed ([ADR 0092](../adr/0092-resumable-bounded-ledger-seal.md)): the commit stages the generation and returns, bounded `epg_sync_step` calls seal the ledger, update the catalog and publish, and the previous generation stays readable meanwhile. A partial write does not expose mixed versions. A newly published generation replaces its current show lists; current availability does not carry forward old shows. Show observations and `epgLastAiring` are not permanent Film identity attributes. Where the published generation is known, absent or mismatched `showsProgrammeRunId` cannot prove the film is hot; explicit `shows: []` means no known availability.

After the pointer switch the commit queues the discovery series of the new generation before its memory-heavy tail (with the ADR 0175 certificate column present, that series is admitted only after the run is `stage=complete` and certified; the pointer switch no longer releases the pause) (watchlist and events, ratings); the write is fenced to the published generation and keeps a live writer or an existing series of the same generation. See [ADR 0030](../adr/0030-discovery-queued-at-publication.md). Under a live D1 pin `persistWatchlist` does not call `saveWatchlist`: the publish commit already wrote the watchlist, and a second `generation + 1` is forbidden ([ADR 0142](../adr/0142-epg-owned-generation-addressed-discovery-slots.md) decision 14). If the pin cannot be read, or the read yields null, the tail writes nothing and the error propagates so the bounded step can retry. It does not copy `watchlist.json`. Watchlist membership is `watchlist_authority` `d1` generation 3 ([ADR 0186](../adr/0186-letterboxd-sync-and-independent-watchlist-authority.md)), not the published programme's captured list. The tail builds no prediction queue (ADR 0245 P12, AIR-892).

A watchlist showing is attached only when the alias index leaves one trusted identity ([ADR 0151](../adr/0151-epg-known-film-title-collision.md), Accepted). The same normalized title on two catalog identities, with no year in the EPG title and runtimes inside each other's contradiction band, is not a Film showing: the slot is an ordinary discovery observation. A year within one of exactly one identity still attaches that film, unless the runtime is beyond `max(45 minutes, 40%)`. A catalog confirmation is stored per slot and becomes the observation's confirmed id only when every retained slot agrees. `stats.identityCollision` counts withheld hot-window slots. The publication diagram is unchanged.

Retention and display are separate from hot processing ([EPG horizons](../reference/domain/epg-horizons.md)): the published generation keeps reliable watchlist shows up to 168 hours ahead, and the 24-hour future window below remains the hot discovery, resolver, prediction and catalog horizon. Availability calculations use a 72-hour lookback for hot showings and a 24-hour future planning window; the last known airing supports a 72-hour availability horizon. These domain computations are not equivalent to ingesting a new EPG. Late resolver activity must respect the pinned generation before writing programme or decisions.

**Current production.** [ADR 0079](../adr/0079-d1-authoritative-published-epg.md) is activated: D1 owns the published programme generation. On 30 November 2026 the marker read `d1`/`open` generation 524 ([re-audit](../evidence/d1-migration/air-546-mutable-r2-reaudit-2026-11-30.md)). `programme.json` and `epg/published-generation.json` are compatibility mirrors, not a fallback. The served Watchlist is `watchlist_authority` `d1` generation 3, written by Letterboxd Sync ([ADR 0186](../adr/0186-letterboxd-sync-and-independent-watchlist-authority.md)); the published generation keeps a captured copy and is not that authority. GET and HEAD do not repair the mirrors; the hourly `EpgOrchestration.ensure` and the publication tail do ([ADR 0108](../adr/0108-epg-mirror-reconciliation-writer.md)). Discovery is `d1`/`open` ([activation record](../evidence/d1-migration/air-320-discovery-activate-2026-11-04.md)). The Cloudflare EPG executor has been `cloudflare` since 8 November 2026 ([AIR-348](../evidence/orchestration/epg-first-natural-run-air-348-2026-11-08.md)).

**Historical (3 November 2026).** [The cutover note](../evidence/d1-migration/air-319-production-cutover-2026-11-03.md) records a scheduled-task run finished by one manual step, and parity that was still open that day. It is not the current acceptance.

**Historical executor-recovery design.** Under the shared reliability contract ([ADR 0089](../adr/0089-shared-orchestration-reliability-contract.md), Accepted), an EPG executor publishes at most once per Europe/Madrid date after 17:00 local time. The "not activated" wording is the state before the 8 November cutover linked above. A failure before the D1 pointer switch leaves the earlier generation published; after a lost response, reading the pointer decides whether this run is already published. Mirror repair writes R2 mirrors only from the currently published D1 generation. Publication may queue Discovery's fenced intent as a fast path, but not in one transaction with the pointer switch; Discovery's `ensure` reconstructs the intent from the published generation if it is missing, and EPG never waits for it. The flowchart above is unchanged; the executor is drawn on the [scheduling page](scheduling-and-orchestration.md#proposed-cloudflare-executors-and-shared-recovery). Contract: [orchestration reliability](../reference/orchestration-reliability.md#epg).

## Finds carry-over between the pin and the replay

Decision: [ADR 0267](../adr/0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md) (Accepted). The schema is migration 0091, applied 21 Dec 2026 ([evidence](../evidence/d1-migration/air-976-0091-apply-2026-12-21.md)).

**Observed 20 Dec 2026 (before the code):** the pin switched the Finds readers to the new run at once; its discovery slots are empty until replay after the certificate, so `GET /api/catalog/available` could return no films ([evidence](../evidence/discovery/air-976-pin-empties-finds-2026-12-20.md)). **Delivered behavior (active since migration 0091 added the column on 21 Dec 2026):** while the pinned run has not replayed, the readers add the rows of the last replayed run that are not occupied in the pinned run; the carry-over ends when the pinned run is marked replayed (one write-once column `published_epg_generation.discovery_replayed_at`, written by Discovery). No copy of slots, no second pointer.

```mermaid
flowchart LR
    pin["Pointer moves to run B"] --> read["Finds / catalogFilms read"]
    read --> own["B discovery rows (always)"]
    read --> check{"B marked replayed?"}
    check -->|no| carry["plus rows of the newest earlier marked run A<br/>whose channel and start are not occupied in B"]
    check -->|yes| only["B only"]
```

## Airing history capture ([ADR 0298](../adr/0298-airing-history-is-one-compact-row-per-broadcast-slot.md))

The batch that moves the published pointer also copies the outgoing run's already started show rows into `airing_history`, one row per `(channel_id, start_ms)`. It is inert while the table of migration `0106` is absent, never blocks a publication, and only the owner's [airing correction](#the-owners-correction-of-one-airing-adr-0333) deletes rows. They are read by `analytics_query` on `/mcp/site` ([datasets `watchlist` and `airings`](../reference/api/mcp.md#analytics-on-mcpsite)). Columns, rules and the fallback are in the [D1 schema contract](../reference/data/d1-schema.md#airing-history-migration-0106).

## Airing context of title-matched showings ([ADR 0333](../adr/0333-the-owner-corrects-the-title-match-of-one-airing.md))

The scan keeps only title and times in the programme. For a showing it attaches to a Film by title it also keeps what else the XMLTV record carried, with the same-title candidate Films, in `airing_context` ([schema](../reference/data/d1-schema.md#airing-correction-record-and-context-migration-0125-applied-31-dec-2026)). The scan step writes it itself and drops it before the seal, so nothing passes between Workflow steps and nothing enters the programme document. It is inert while the tables of migration `0125` are absent and never fails a publication. A press of the correction below copies it into its record.

## The owner's correction of one airing (ADR 0333)

In «Программа» the owner can detach the title match of one airing («Не тот фильм»), then choose another Film for it (of the catalogue or from TMDB), and undo either press at once ([ADR 0333](../adr/0333-the-owner-corrects-the-title-match-of-one-airing.md), [route](../reference/api/guide.md#post-apiairing-correction)). A choice is a row with `basis = 'owner'`.

```mermaid
flowchart TD
    press["POST /api/airing-correction: detach, choose or undo"] --> batch["One D1 batch"]
    press --> add["Choice of a Film to be added: TMDB read, then under the Discovery lease"]
    add --> intent[("airing_press_intent (append-only)")]
    intent --> admission["Admission of ADR 0313 and canonical Film"]
    admission --> batch
    press --> removal["Undo of a press that added: removal of ADR 0311"]
    batch --> record[("airing_press (append-only)")]
    batch --> rows[("published_epg_show and airing_history")]
    record --> answer["Live answers, computed per airing"]
    answer --> scan["EPG scan: report the slots of answered airings"]
    scan --> publish["Publication batch: delete exact rows, insert owner rows"]
    publish --> rows
    publish --> catchup["Catch-up after the commit"]
    catchup --> rows
    answer --> read["Programme reads: sealed document without refused shows"]
    answer --> discovery["Discovery insert and replay: the airing is occupied"]
```

- **The same airing** in a later run: same channel, same normalized title (and year when both state one), a start at most 30 minutes and less than half its length from the first answered start; the nearest one wins.
- An answer applies until 72 hours after the airing ended. The Films it refused add up; after a detach another Film matched by title is shown.
- A choice replaces whatever title matching holds at the airing. The scan reports the programme of every answered airing (`correctionSlots` of the programme document) whatever title matching decides for it, except on a `deny_all` channel or a slot contested by two programmes, and each publication writes the `owner` row from that slot, deriving the key, references and canonical id from the chosen Film again. A Film without a trusted movie id or removed from the catalogue is not shown; the refusals stay.
- An `owner` row is never carried from the last replayed run while a run waits for its replay: the publication of that run writes its own. A choice pressed after the scan step of a run read the answers and before that run is committed, on an airing the run neither matched nor read, appears with the next publication. When the served run holds no row at the airing, the choice is written from the slot the scan of that run read, else at the detached start.
- A chosen airing has one history row: a publication that claims another slot for it removes the row at the old start and, once the new slot has started, writes it there.
- A choice of a Film without a current catalogue record adds it first by the admission of [ADR 0313](../adr/0313-owner-adds-a-missing-film-from-a-limb-card.md), with no observation and no identity decision. That the press adds it is recorded before the admission, so a repeat after a failure keeps it ([route](../reference/api/guide.md#adding-the-chosen-film)). The undo of that choice then removes the Film unless something else holds it.
- Only the newest live press of an airing can be undone (`press_superseded`, also asserted inside the undo batch).
- The readers that serve assigned (`discovery`) rows also serve `owner` rows: the completed and keyed programme reads, the assigned-shows signature, Finds (so a chosen Film outside the Watchlist with a high prediction is a Find) and the slot analytics `find` field.
- The completed programme read keeps a Film whose every showing was detached, with `shows: []` and `availableUntil: null`: it is still a member.
- The publication and catch-up deletes remove nothing once an undo has landed after their answers were read, and their inserts add nothing after any later press; the live answers are then read again.
- The publication statements assert nothing about presses. A batch that fails with them is committed without them and the catch-up applies them; a failed catch-up or unreadable answers are logged (`airing_correction_unapplied`, `airing_correction_unreadable`) and the next publication applies them. A publication never fails because of a press.
- The newest press number is part of the guide epoch and of the kept assigned-row and Finds candidate keys.
- A revert of the code leaves the records; the next publication matches by title again, and removed history rows of past airings are not restored.

## Pruning old generations ([ADR 0314](../adr/0314-old-published-epg-generations-lose-their-content-rows.md))

After a publication, one bounded step (`PublishedEpg.pruneOldGenerations`, the `prune` unit of the seal publish step and the unstaged publish path) deletes the `published_epg_show`, `published_epg_member` and `published_epg_document` rows of generations outside the kept set. Headers, stage rows and `airing_history` stay. It is delivered **off**: it runs only with the [`PUBLISHED_EPG_PRUNE`](../reference/feature-flags.md) variable `on`, which needs a separate owner approval. It deletes nothing unless the published-EPG authority is `d1` and its cutover `open`, checked again inside every delete batch. This page records no live value.

| Rule | Behaviour |
| --- | --- |
| Kept | The pinned generation and anything newer, the two `published` generations before it, and the newest earlier replayed one, ordered by `(created_at, programme_run_id)`. A `withheld` generation does not count toward the two |
| Proof | Every slot that had started by the generation's publication time has an `airing_history` row at its `(channel_id, start_ms)`; otherwise the generation stays and is listed as `unproven` |
| Re-check | Each delete statement of a batch applies only while the generation is still outside the kept set |
| Bounds | Batches of 5,000 show rows, at most 60,000 show rows or about 8 s per step; the first batch of a generation also removes its members and documents |
| No show rows | A generation without show rows is not touched |
| Failure | The step never throws and never holds a publication; it logs `published_epg_prune` (`generations`, `showRows`, `memberRows`, `documentRows`, `unproven`, `unprovenRuns`, `remaining`, `outcome`) |

A generation **without documents is a pruned generation**. The notification reconciler reads stored history from `published_epg_show` and `airing_history`, and counts a pruned generation's covered days from its header (the publication time stands in for the latest show start). Activation is irreversible: recovery is only D1 Time Travel of the whole database. Turning the variable off stops further deletion and restores nothing. After activation, `film-person-e6-measure.mjs`, `airing-history-backfill.mjs` and `d1-migration-window-production.mjs` report zero or smaller figures for pruned generations.

## Completed programme read ([ADR 0142](../adr/0142-epg-owned-generation-addressed-discovery-slots.md), stage 4a)

The published programme has two reads. The **sealed read** (`PublishedEpg.readDocument`) returns the document the EPG sync stored; it is internal to publication (staging, the publish commit, the watchlist part, membership checks). The **completed read** (`PublishedEpg.readCompletedProgramme`, and `readDocumentAt` for the `programme` kind) adds the rows Discovery assigned to the run (`published_epg_show.basis = 'discovery'`) and the owner's choices (`basis = 'owner'`, [ADR 0333](../adr/0333-the-owner-corrects-the-title-match-of-one-airing.md)) with one statement: each member's `shows` are completed and sorted by `(start, channelId)` with `availableUntil` recomputed, and the Films of the run that are not members are listed in the additive `catalogFilms` (identity and shows only; no Film data yet). With no assigned row the completed programme equals the sealed document. Assigned rows never change `published_epg_authority.generation`, the members or the watchlist document, so the existing generation check around a read still proves the sealed part, and every Discovery writer changes the assigned rows of an observation in one transaction. The **keyed read** (`PublishedEpg.readKeyedShowsAt`, AIR-867) returns the shows the completed read would hold for a given list of storage keys, from the show rows only, with the same fence and the same carry-over predicate; the Watchlist composition uses it for members without a stored record. It is a narrower form of the completed read, not the `film.id` availability reader of [ADR 0248](../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md): it decides no identity, uses no `canonical_film_id`, and retires with the other storage-key readers (E6) when the composition moves to that reader.

Everything a reader or an R2 mirror sees is the completed programme: `GET /api/programme`, the catalog routes through `readDocumentAt`, `repairMirrors` (the hourly reconcile rewrites the R2 programme mirrors when an assignment landed since the last write; that lag is accepted). the revert that carried a Discovery generation guard is retired ([ADR 0162](../adr/0162-d1-only-authority-retire-rollback-toolchain.md)), so no flip of the marker exists to guard. Because the offline connector copy must hold what the projector reads, `published_epg_show` joined the moving Discovery copy tables (`DISCOVERY_COPY_TABLES`: copied last and re-read by the resync, so the copy is 40 tables). The prediction queue rebuild (`buildPredictionQueue`) under a D1 pin takes each Film's showings from the same completed programme (`films` and `catalogFilms` by TMDB id) and never reads `hotEnteredAt`: the late tie-break is the earliest start among those showings, then `discoveredAt`, then the id. A D1 pin whose `programmeRunId` is not the caller's completed programme is not treated as R2: the rebuild reloads that pinned generation, or fails closed (`published_epg_unavailable`) and writes no queue. Outside D1 the record's own `shows` still rank the queue, still without `hotEnteredAt`. Under a live D1 pin, `replaceCatalogAvailability`, `mergeCatalogIdentity` (the D1 publish/seal catalog path) and `touchCanonicalFilm` / `catalogFilmFromDetail` keep identity data and aliases and do not rewrite `shows`, `availableUntil`, `showsProgrammeRunId`, `epgLastAiring` or `hotEnteredAt`; R2 still stamps those fields. Discovery assignment, replay and those catalog writers execute no statement on `film_alias` (owner decision R3).

### Availability-field consumers

| Field | D1 published authority | R2 published authority |
| --- | --- | --- |
| `shows` | Completed programme (`films` + `catalogFilms`) for `GET /api/programme` (`presentCatalogFilms`), Film/Person `observedShows` (members and `catalogFilms`, matched by id or TMDB), and mirror repair. Catalog record `shows` are not a second source. Finds and prediction coverage no longer read this projection: they read the rows by `film.id` ([AIR-1155](../reference/domain/film-availability.md#finds-and-coverage-by-filmid-air-1155)). | Record `shows` of `epg/discovered-films.json` / admission payload for Finds, the film page, coverage and Film/Person when the sealed programme has no `catalogFilms`. EPG sync (`replaceCatalogAvailability`) and Discovery (`touchCanonicalFilm`) still write them. |
| `availableUntil` | Recomputed from completed `shows` on the programme route. | `withAvailability` / `availabilityDeadline` on watchlist/programme Films. |
| `showsProgrammeRunId` | Pin of the completed read. Finds/film page still require the overlaid run id to equal the pin. | Same-run gate on the record. |
| `epgLastAiring` | Derived from completed `shows` where a reader needs a latest start. | `filmIsHot` fallback and `replaceCatalogAvailability` / `touchCanonicalFilm` writes. |
| `hotEnteredAt` | Not read. Queue late tie-break is earliest start, then `discoveredAt`, then id. Not written under D1. | Not read. Still written by `touchCanonicalFilm` on R2. |
| `aliases` | Identity data on the catalog record and, for a watchlist Film, on the verified decision/observation. Scan and Discovery alias indexes (`src/sources.js`, `src/discovery.js`), Finds title rule, UI search (`public/app.js`). Never written into the programme document. Never written to canonical `film_alias` by Discovery. | Same identity writers. |

Stale availability bytes on a D1 admission payload are dropped on the next identity write (`touchCanonicalFilm`, or `mergeCatalogIdentity` when the staged record's identity actually changed or the Film is staged-only). Untouched live rows keep leftover bytes so `sealCatalogStep` does not rewrite the catalog. `replaceCatalogAvailability` still does not rewrite or strip the whole catalog in one pass. D1 readers ignore leftover bytes until that write. Film/Person `projectFilm` / `observedShows` takes shows from the completed programme (`films` matched by id or TMDB, then `catalogFilms`) when `catalogFilms` is present (the D1 projector stamps `[]` when the pin has no assigned rows). A Film absent from that list has zero shows; body `shows` / `epgLastAiring` are not a second source. The R2 projector path still uses the member record, then the Film body. The programme screen does not list presented `catalogFilms` in the watchlist grid; they remain a completed-read field for Finds, the film page and coverage. Not remaining from the completed-read work: natural-run delay measurement.

## Moving a live EPG Workflow onto a deployed version

The EPG Workflow instance runs the Worker version it was created on. The owner-only `epg_workflow_rollover` operator ([ADR 0176](../adr/0176-controlled-epg-workflow-rollover.md), [sequence](scheduling-and-orchestration.md#controlled-epg-workflow-rollover-adr-0176-proposed)) hands the run to the next series of the same run key while the instance sleeps. The published pointer, `sync.json`, the staging and the Discovery handoff are untouched: the successor continues from the same run and checkpoint, and no publication is repeated.

## Degraded read from R2 mirrors ([ADR 0177](../adr/0177-read-only-mirror-fallback-for-film-and-programme.md))

Retired (AIR-649): no read is answered from the R2 compatibility mirrors. A failed programme or Watchlist read is a typed refusal and the page offers a retry ([failed reads](../reference/api/degraded-reads.md)). The mirrors are still written and still have their other readers.

## Accepted design (not implemented): the EPG reads one Watchlist snapshot ([ADR 0186](../adr/0186-letterboxd-sync-and-independent-watchlist-authority.md), Accepted; not implemented)

**Status (21 Nov 2026, [AIR-569](https://trello.com/c/yaXv2oj6)):** delivered **dormant**. `beginSync` reads the Watchlist marker first; only `d1` (open) replaces the Letterboxd fetch by one read of the last complete snapshot (`WatchlistD1.pinForEpg`: count and digest verified, no wait, no TTL, `watchlist_stale` above 24 h) and records `run.watchlistSnapshot` (`version`, `snapshotId`, `lastSuccessAt`, `listSha256`). A pinned run skips `persistScan` (`scanOutcome` `skipped_snapshot_pinned`), its removal hand-over and the `watchlist` Event, and writes no ingest status of its own; an unpinned run (legacy, or an EPG run in flight across a cutover) keeps today's tail, because the decision is keyed on the run's own field and not on the marker. A refusal (`watchlist_snapshot_absent`, `watchlist_unavailable`, `watchlist_authority_closed`, `watchlist_writes_held`) is a D1 fault, never an ingest failure and never a Letterboxd fetch. A pinned run starts at the `epg` stage with no pending members: the metadata stage fetches Letterboxd pages, so a pinned run never enters it and never calls Letterboxd; the canonical metadata and admission path belongs to the Letterboxd Sync (AIR-570). With the marker `d1`, `PublishedEpg.writeMirrors` and `repairMirrors` no longer write or compare the root `watchlist.json` (it belongs to the Letterboxd Sync and its reconcile); the two direct fallback writes of the root key (sealed and single-call publication) ask the CURRENT authority (`epgMayWriteWatchlistRoot`) and not the run's start-time pin, so an unpinned run that was in flight across `epg -> d1` cannot overwrite the Watchlist's root mirror (the writer drain and authority switch race belongs to the AIR-571 plan); the generation-addressed copy stays EPG-owned, an unreadable marker fails closed (the root write is skipped), and with the marker `epg` or the tables absent the EPG owns the root mirror exactly as before. The prediction queue's membership is the current snapshot when the marker is `d1` (`watchlistQueueMembership`), with programme and show facts still from the pinned generation. Nothing is applied or switched here.

**Member facts of a pinned run ([AIR-697](https://trello.com/c/hgcBWBXg)).** The snapshot holds only `lid`, title, year and URL, and `metadata_cache` has no writer for a member added since the Letterboxd metadata stage stopped. `beginSync` therefore builds each member from canonical D1 by `film.id` (ADR 0244): identity (`tmdbId` or `tmdbTv`, and the typed `tmdbLink`), the Russian-first display title (read in chunks of 80 Films; the publication's Wikidata and reviewed-dictionary localization skips a member that has one), the film facts (`catalogWatchlistFactsFromD1`, set statements per chunk), the distribution titles (`readSearchTitles`) and the credits (`catalogEmbeddedCast`, in `canonical` Person mode; its reads are batched but grow with the number of Films; actors are cut to `PROGRAMME_ACTOR_LIMIT`, and it is read in batches of 100 members: a refused batch, for example in a D1 overload window, is read again after 5 s and after 12 s, and only the members of a batch still refused then stay without credits, which never fails the run; the next run reads them again. Each refused round logs `epg_member_credits_unavailable` with the cause class and the member count). The frozen `metadata_cache` is not read (ADR 0244 D8d2): a fact canonical D1 does not hold stays absent, and the search keys are the member's own title and the canonical titles and aliases ([retirement runbook](../runbooks/metadata-sync-retirement.md#readers-of-the-frozen-d1-metadata_cache)). A movie id the owner retired, left untrusted beside the Film's trusted TV claim, is not a conflict: the Film is read as a TV Film. A conflicting identity gets no identity and no canonical facts. The same canonical facts answer the movie id the Letterboxd Sync passes to rated-admission retention, and the title, year and movie id of its Watchlist Event; neither reads the cache. A Film without a movie id is still found for retention by its Letterboxd claim, and the removal hand-over uses the Letterboxd id only. In a pinned run the report's `metadataMissing` counts members with no canonical TMDB identity and `peopleMissing` members with no credits. The known-film scan of the publication thus uses the fetched titles; a member is searched from the next run, not inside the current generation. A canonical identity, fact or title read fault fails the run start, never a run without titles.

Today `beginSync` fetches the Letterboxd watchlist and a fetch failure prevents the run. The proposal moves membership into its own D1 authority written only by the Letterboxd Sync; the EPG takes **one** read of the last committed snapshot when the run starts and is then self-contained. The diagram is the future path; the shaded nodes do not exist, and with the Watchlist marker `epg` or absent the fetch above is the only path.

```mermaid
flowchart TD
    snap[("Proposed Watchlist authority<br/>current pointer + snapshot versions")]
    begin["beginSync at 17:00 Madrid<br/>one read, count and digest verified<br/>no wait for the 16:30 slot, no Letterboxd call"]
    run["Run copies the ordered list<br/>records version, snapshot id, lastSuccessAt"]
    stale{"older than 24 hours?"}
    warn["watchlist_stale warning on the run,<br/>status, read model and monitor<br/>the run still proceeds"]
    gen[("Programme generation<br/>programme + watchlist COPY of the pinned version")]
    reader["Readers: current snapshot membership<br/>plus the generation's show rows"]
    join["New Film joins with shows at once only with<br/>trusted identity and a stored confirmed slot<br/>otherwise at the next scan"]
    snap --> begin --> run --> stale
    stale -->|yes| warn --> gen
    stale -->|no| gen
    snap --> reader
    gen --> reader --> join
    classDef proposed fill:#fff3de,stroke:#a56c2b,color:#42300e
    class snap,begin,run,warn,reader,join proposed
```

There is no hard TTL. The run fails closed only when no snapshot exists or it cannot be read, which is a D1 fault and not a Letterboxd one. The EPG remains the only writer of the programme generation ([ADR 0142](../adr/0142-epg-owned-generation-addressed-discovery-slots.md) decision 3); the generation's watchlist part becomes a copy of the pinned snapshot, and the scan, retention and removal-event steps leave the EPG commit tail. The immediate join is a read-time composition and writes nothing.

## Channel policy in the EPG scan ([ADR 0187](../adr/0187-epg-channel-authority.md), [ADR 0191](../adr/0191-epg-channel-policy-in-the-scan.md))

Channels have their own D1 tables with a provider category, a per-category policy and an optional owner override; the owner-only `/admin/channels` page imports an M3U and edits owner categories and overrides. Since [ADR 0198](../adr/0198-retire-epg-channel-policy-flag.md) the policy is applied to every EPG scan unconditionally: no Worker variable selects the mode and an unfiltered `legacy` scan can no longer be started (older published generations and events that carry no mode still read as `legacy`). **`filtered`** (one available, non-empty, consistent snapshot): each EPG sync reads it once before the feed is fetched, materializes an in-memory `Map<channelId, {policy, basis}>`, and `scanEPG` looks each in-window programme up once, before Film matching: `deny_all` ignores it, `known_only` keeps only a reliably identified Film, `discover` runs the unchanged pipeline. **`degraded`** (snapshot unavailable, absent, empty or torn): every channel is `known_only`, no unknown candidate is created, the event warns and claims no revision, and the EPG is published anyway; a Channel authority failure never blocks the EPG. In `filtered` mode the declared XMLTV channels the snapshot lacks are registered by one best-effort batch at the boundary between the declarations and the first programme of the same single pass; it is not tied to the publication and its failure never fails the scan. The mode is stored in the published generation and the continuity guard compares the minimum broadcasts only between generations of the same mode. The `epg` event carries the policy counters, the mode and, when filtered, the revision and digest of the applied map. The diagram shows the contract and the scan flow.

```mermaid
flowchart TD
    m3u["M3U groups and tvg ids<br/>(source of classification)"]
    plan["Pure import plan: M3U tvg ids and XMLTV ids,<br/>tvg_1259 to ch1259, tvg_1 to ch001;<br/>duplicate or unknown group refuses the plan;<br/>unlisted channels are kept, never deleted"]
    tables[("D1 channel tables, one snapshot revision:<br/>provider category, owner category, owner override")]
    snapshot{"One bounded snapshot read per sync:<br/>available, non-empty, consistent?"}
    degraded["degraded mode:<br/>every channel known_only, no unknown candidate,<br/>warning in the event, no revision claimed,<br/>EPG still published"]
    filtered["filtered mode:<br/>in-memory map pinned for the whole scan"]
    derive["Effective policy per channel:<br/>override, owner category, provider category, else known_only"]
    scan["scanEPG, one pass: one map lookup per programme<br/>by channel id, before Film matching"]
    deny["deny_all: programme ignored"]
    known["known_only: reliable Film identity only,<br/>no unknown candidate, no TMDB"]
    disc["discover: unchanged pipeline"]
    register["Declaration boundary of the same pass: best-effort batch<br/>registers declared XMLTV ids the snapshot lacks,<br/>no category, known_only, not tied to publication"]
    event["Immutable epg event and published generation:<br/>mode, post-filter counts, counters, warnings,<br/>revision and digest only when filtered"]
    guard["Continuity guard: raw, coverage and horizon checks always;<br/>minimum broadcasts only between generations of the same mode"]
    shows["published_epg_show and discovery_observation_show:<br/>own keys, no foreign key to channels"]
    m3u --> plan -->|"fenced batch at the expected revision"| tables --> snapshot
    snapshot -->|"no"| degraded
    snapshot -->|"yes"| filtered --> derive --> scan
    degraded --> scan
    scan --> deny
    scan --> known
    scan --> disc
    filtered --> register
    register -->|"new revision, no policy change"| tables
    scan --> guard --> event
    shows -.->|"channel_id of a show is the lookup key, by id only, never by name"| scan
```

## Target role of EPG (Accepted target, [ADR 0237](../adr/0237-d1-native-target-architecture.md); not current behavior)

The publication flow above is unchanged. In the accepted target the published EPG supplies availability and priority only. Each show is related to the canonical `film.id` when written, the EPG title stays a source reference, and Film metadata is read from the canonical Film, never from the EPG document. A republication changes availability and priority and no model input; a metadata correction needs no republication.

```mermaid
flowchart TD
    feed["EPG feed"]
    shows[("Published generation: shows related to film.id at write")]
    film[("Canonical Film and its metadata")]
    avail["Availability and priority, derived"]
    consumers["Consumers read Film facts by film.id"]
    feed --> shows --> avail
    shows -->|"film.id"| film
    film --> consumers
    avail --> consumers
    classDef future fill:#fff3de,stroke:#a56c2b,color:#42300e
    class avail future
```

## EPG supplies availability and priority only ([ADR 0244](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md), Accepted)

The EPG Producer's Film metadata input (`filmFactsOf` `metadata` and `sync`) is retired ([AIR-818](https://trello.com/c/FRFgtI1w)). The legacy `metadata_sync` stage and every code path of the R2 `metadata.json`, `titles.json` and `people.json` mirrors are removed ([AIR-821](https://trello.com/c/9dvgSlVo)); the objects are deleted separately, each under its own owner GO. The credits input retires after C1 **lifecycle coverage** under [ADR 0269](../adr/0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) (**Accepted**), not pair-parity. The D8b credits census production reader is dormant ([AIR-817](https://trello.com/c/Rqg2B3EJ)); the one `observed` census is [AIR-897](https://trello.com/c/vdnOqIlv) **O2 with gaps**, not pair-parity PASS.

[ADR 0269](../adr/0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) (**Accepted**) makes Catalog Enrichment the sole automatic Film-credits writer. Occupancy resolution (Decision 4) is current C1 runtime: mixed extras are visible and resolvable, not a write freeze. EPG `film_credits` is not emitted and is not in `epg_commit.requires` (`EPG_FILM_CREDITS_RETIRED` in `src/canonical-producer-required-children.js`, not a feature flag). Person units stay. Stored extras stay add-only. Metadata D8c ([AIR-818](https://trello.com/c/FRFgtI1w)) is current: `EPG_FILM_METADATA_RETIRED=true`, so `film_facts` carries title and identity facts only ([runbook](../runbooks/epg-film-metadata-retirement.md)). The `metadata_sync` stage and the R2 mirror writes ([AIR-820](https://trello.com/c/TYmbu7i0)) are retired in code by `METADATA_SYNC_RETIRED=true` in `src/worker.js`: an unpinned run also starts at `epg`, and a run left at `metadata` advances without a fetch or a cache write ([runbook](../runbooks/metadata-sync-retirement.md)). Object deletion is AIR-821.

```mermaid
flowchart TD
  epg["EPG Producer"] --> avail["availability and title alias"]
  epg --> facts["film_facts title and identity"]
  epg --> person["person_mutation and person_state"]
  epg -.->|not emitted| cred["retired film_credits child"]
  c1["C1 credits"] --> store[("film_person_credit")]
  c1meta["C1 core"] --> meta[("film_metadata")]
```

## Target: availability related to `film.id` at write, read by `film.id` ([ADR 0248](../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), Accepted; the E1a/E1b writers and the E1c reader exist, the Person catalog reads it, the other consumer cutovers are not implemented)

In the deployed system the show rows carry only a legacy source key (a member's Letterboxd id, or `tmdb_<n>`), and the remaining legacy readers bridge to a Film by Letterboxd and TMDB keys or decode the whole programme document; Finds and coverage read by `film.id` (AIR-1155). Discovery assigns a showing only to a programme member or a Film with a `discovery_admission` row, so an admitted Film from another source cannot receive one. The proposal keeps the published generation as the only authority and adds typed source references and one relation column, attached by the identity resolver itself (initial attachment only). Only the typed-reference writes of the `publish` and `assign` boxes exist (AIR-846, E1a: inert, behind a default-off setting, columns not applied), with the E1b binding and the dormant E1c read/correction behind the same predicate (see the status paragraph after the diagrams); every other node below is the proposal, and the shaded nodes are the part still to be built.

```mermaid
flowchart TD
    publish["EPG publish commit moves the generation:<br/>INSERT SELECT of the staged rows,<br/>typed references staged by the publisher"]
    assign["Discovery guarded insert, assign and replay:<br/>same decision hash, slot, lease and fence,<br/>never moves the generation"]
    resolver{"Identity resolver itself:<br/>found or redirected, no competing claim, LID and TMDB agree,<br/>marker open, shared pair veto"}
    rows[("published_epg_show: film_id legacy key,<br/>source_lid, source_tmdb, canonical_film_id")]
    unattached["canonical_film_id stays NULL:<br/>refused or identity moved before the write,<br/>publish not aborted, no Film created"]
    binder["Binder, Discovery cheap pass under its lease:<br/>current run only, initial attachment WHERE NULL,<br/>never unbinds, never reassigns"]
    stale["Attached row the resolver would now refuse:<br/>excluded from availability for every consumer,<br/>coverage incomplete"]
    correction["Existing owner-gated identity correction:<br/>named compare-and-set while the same predicate holds,<br/>coordinates kept, receipt is the evidence"]
    publish --> resolver
    assign --> resolver
    resolver -->|"found and read-set still current"| rows
    resolver -->|"otherwise"| unattached
    unattached --> binder
    binder -->|"resolver now answers found"| rows
    rows -.->|"claim no longer owned"| stale
    stale --> correction
    correction --> rows
    classDef proposed fill:#fff3de,stroke:#a56c2b,color:#42300e
    class resolver,rows,unattached,binder,stale,correction proposed
```

```mermaid
flowchart TD
    ask["Consumer asks for N Films by film.id:<br/>Film page, search, Predictions, Enrichment"]
    pin{"Marker d1 / open and a pinned run?"}
    unavailable["unavailable: typed 503, never an empty list"]
    read["One SQL snapshot:<br/>marker, rows of the survivor and its redirect ancestors,<br/>probes for unattached, stale and reference-less rows,<br/>within the row cap"]
    known["Known shows and ADR 0114 filmAvailability,<br/>coverage known_only, never a Film-level absent"]
    incomplete["coverage incomplete: unattached, stale or reference-less rows,<br/>or cap exhausted, typed partial, no value for sorting"]
    ack["ADR 0232 acknowledgement:<br/>assigned or positively absent per slot,<br/>addressed candidate path, not this reader"]
    window["Filter and sort driver:<br/>pinned run by start_ms over now minus 72 h to now plus 24 h,<br/>grouped by resolved survivor, cursor keeps asOf;<br/>no value follows valued Films in film_id order"]
    ask --> pin
    pin -->|"no"| unavailable
    pin -->|"yes"| read
    read --> known
    read --> incomplete
    known -.->|"supplies the assigned side only"| ack
    window -.-> ask
```

**Whole-window read (AIR-997).** The filter and sort driver of the diagram does not ask the by-film read for its Films. `readAvailabilityWindow` reads the window rows and the identity of all their stored Films in one D1 batch and answers complete, incomplete or unavailable for the whole set ([contract](../reference/domain/film-availability.md)). The programme filter of the Person list and filmography uses it.

**Film aggregate consumer (E5a).** The read of the diagram above is also the `availability` section of the Film aggregate, over the resolution the request already holds (`src/availability-section.js`; [contract](../reference/api/film-aggregate.md#availability-by-filmid-adr-0248)). Neither the aggregate nor the sections of the typed Film read (`src/film-page-sections.js`: permanent film page, Admin card, AIR-1055, with the ADR 0267 carry-over) reads show rows by `storageIds`.


**Admin (E5e): no document read.** The Admin snapshot is removed and the Admin pages do not read the programme document: the publication gives Admin the run id and its membership ([ADR 0273](../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) amendment 9). The [availability reference](../reference/domain/film-availability.md) lists every reader.

**Predictions priority consumer (E5b): dormant.** The Hot priority and the earliest start also exist as relations over the same rows by `film.id` (`src/film-prediction-availability-provider.js`; [contract](../reference/domain/film-availability.md)). It is not in the bundle and nothing calls it: Predictions ranks from the completed programme, so no boundary of the diagrams changes until the Predictions cutover.

**Search filter and sort: served (AIR-856).** `GET /api/catalog/search` and `GET /api/admin/film-search` offer the `available` and `soon` filters and the `availability` sort over the whole-window read ([contract](../reference/domain/film-search.md#availability-filter-and-sort)): `openAvailabilityWindow` of `src/availability-reader.js` reads the window once for each page that asks for it, keeps nothing and writes nothing. A request that asks for neither reads no show row for it.

**Enrichment priority consumer (E5c).** The Catalog Enrichment drain asks the by-film reader for the availability fact of its priority (`src/catalog-enrichment-availability.js`, contract in [film availability](../reference/domain/film-availability.md)), only for the Films of a pick whose class depends on it, in due order and only until it knows the next live and the next background Film of each kind it picks from. It no longer reads the members of the pinned generation. The boundaries of the diagram do not change.

The programme document stays the sealed record of one publication and the source of the `/api/programme` and `/api/watchlist` published view; availability consumers stop decoding it. User-visible archive readiness (ADR 0114) and the Predictions Hot priority (ADR 0245, ADR 0154) stay separate functions of the same rows. The R2 mirrors are unchanged by the proposal; their degraded read is retired ([ADR 0177](../adr/0177-read-only-mirror-fallback-for-film-and-programme.md)).

**Status of the target (history below; current rule: AIR-861, last sentence) after AIR-846 (E1a), AIR-848 (E1b) and AIR-849 (E1c).** Everything in the diagram except the typed-reference and `canonical_film_id` writes of `publish`, `assign` and the `binder`, the by-film/window read, the dormant page read and the named correction, is target, not implemented. What exists is the numbered schema file `migrations/0069_availability_source_refs.sql` (applied 8 Dec 2026) and the flag-gated reference writers, off by default until the E3 activation below; rows published before activation still carry only the legacy key (the schema itself was applied on 8 Dec 2026). The `publish` and `assign` boxes above may record `source_lid` and `source_tmdb` when `AVAILABILITY_SOURCE_REFS` is `on` and the columns are present; after AIR-848 (E1b) the `resolver` and `binder` boxes are implemented behind the same predicate (the shared resolver binds `canonical_film_id` at publish and at Discovery's slot insert and replay under an in-statement guard, and the binder moves `NULL` to survivor in the Discovery cheap pass; both are inert while the setting is off or the columns are absent; since AIR-1005 the publish resolves all its references in one resolver call, and a Discovery series does not complete while the replay or binder lap of the pinned run is open, so a slow D1 delays the attachment instead of leaving it undone, [evidence](../evidence/discovery/air-1005-replay-binder-lap-2026-12-22.md)); after AIR-849 (E1c) the `stale` and `correction` boxes and the second diagram's read are implemented (`src/availability-reader.js`; its only consumer is the Person catalog, AIR-997; the named correction runs only behind the same predicate after the owner-gated identity correction's fenced batch), so no existing production reader changed. See the [schema contract](../reference/data/d1-schema.md#availability-typed-source-references-air-846-e1a-numbered-migration-0069-applied-2026-12-08-inert) and the [availability reference](../reference/domain/film-availability.md). AIR-850 applied migration 0069 on 8 Dec 2026 under the exact operator package (setting then still off; [apply runbook](../runbooks/availability-source-refs-apply.md)). The E3 activation of the same predicate was executed under [AIR-851](https://trello.com/c/qQWKb04u) on 8 Dec 2026 (owner GO, with a recorded deployment deviation and recovery; [execution evidence](../evidence/d1-migration/air-851-e3-activation-execution-2026-12-08.md)) — the `publish`/`assign`/`binder` writes are now live on the next natural publication, evidence delivery is pending Controller merge and natural-generation acceptance is pending after it, and no diagram boundary changes until parity and cutover. **AIR-861:** the setting is retired; the `publish`, `assign`, `resolver` and `binder` boxes run whenever the columns are present and nothing is written without them. The text above records the delivery history.

## Not implemented: the window index for «Программа» ([ADR 0284](../adr/0284-programme-section-choose-films-by-tv-channel.md), Accepted)

**Future design.** Nothing below exists in the code; the ADR is accepted and the horizons and readers described above are unchanged.

- The existing whole-window read of the availability reader would also return its accepted shows: one D1 batch that picks the pinned and carry runs inside its own statements. The browser orders and pages that list; there are no server cursors.
- For that section only, the window would be `[now − 72 h, now + 168 h)` over stored rows: Watchlist title matches reach +168 h from publication, other Films only publication + 24 h. The main page, Finds, the catalog API and the film availability states keep their 24 hours. No scan, matching or retention horizon changes.
- The carry-over between the pin and the replay would apply through the same shared predicate as the Finds readers.
- The answer names `(pinned run, generation, carry run, replay mark)`, a hint that makes the client read the list again; rows that move inside one of those appear at the next read. Nothing is persisted.

## Notification Center reader of the window ([ADR 0291](../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md), stage 1)

A consumer of the published window by `film.id`, not a second producer or availability authority (`src/notification-reconciler.js`, AIR-1070). Its input is `readGuideWindow`: every accepted show from `now − 72 h` to the stored 7-day future, including the carried Discovery rows; an `unavailable` answer writes nothing. `ok` and `partial` are both accepted; the baseline and rebaseline also require the pinned run to be marked replayed.

Accepted limit (Product Owner, 24 December 2026, [AIR-1071 evidence](../evidence/air-1071-notification-pass-measurement-2026-12-24.md)): after a pause over 48 hours, a Film attached only after the silent rebaseline, to a show published during the pause, can still notify.

An availability episode opens when the earliest current show starts after the latest known one, no accepted stored show of the Film (or of a Film merged into it) lies between, and at least 14 Madrid days between them are **covered** (3 for a Film with an active «Особо жду» subscription, [amendment 4](../adr/0291-notification-center-reconciles-one-notification-per-film-episode.md#amendment-4-2026-12-25-air-1153-a-shorter-gap-for-a-subscribed-film), AIR-1153; for such a Film the gap may also lie between known starts, while an earlier show is still in the window). A `published` and Discovery-replayed generation covers every day from that of `published_at − 72 h` to that of its latest show start; a [pruned generation](#pruning-old-generations-adr-0314) counts its publication time instead of its latest show start. The stored shows are the rows of `published_epg_show` and `airing_history`. A stored row whose source reference the Film does not hold (a stale attachment) does not count. It states "no known show", never absence. The [feed](../reference/api/notifications.md) shows current availability from the by-film reader; the UI is not implemented.

## Airing rarity ([ADR 0322](../adr/0322-airing-rarity-is-a-derived-per-film-projection.md), Accepted; filled 30 December 2026)

A derived projection per canonical Film over the airing history. It owns no fact, and publication and Discovery neither call it nor wait for it.

```mermaid
flowchart LR
    hist["airing_history"] --> step["Hourly maintenance step"]
    pin["Pinned run: started shows"] --> step
    redir["film_redirect"] --> step
    ep["film_show_episode"] --> step
    head["Generation headers: days covered from the first replay mark"] --> read["Finds and Watchlist reads (not implemented)"]
    head --> step
    win["Published current and future shows"] --> step
    win --> read
    ep --> read
    redir --> read
    step --> proj[("film_airing_rarity (migration 0122)")]
    proj --> read
    proj --> note["Notification reconciling step"]
    note -->|writes episodes| ep
    step -->|earlier covered days from history| state[("Rarity state: fill, reliability, repair")]
    repair["History repair writers"] --> state
    state --> read
    note --> pass["Notification pass last_success_at"]
    pass --> read
```

The step recomputes only Films whose airing days, identity or episode changed. A reader answers `unknown` while the projection is not reliable.

Delivered (AIR-1270): the shared rules ([`src/airing-rarity.js`](../../src/airing-rarity.js): readiness probe, reliability, one predicate for a filter and a keyed read), the step ([`src/airing-rarity-maintenance.js`](../../src/airing-rarity-maintenance.js)) and the repair protocol of the attach and backfill scripts ([`src/airing-rarity-repair.js`](../../src/airing-rarity-repair.js)). Everything is inert while the tables are absent, and the step stays inert until the owner-approved fill has set `fill_started_at` and the earlier covered days; it never starts a fill. The readers (AIR-1272) and the rare notification reasons (AIR-1275, [API](../reference/api/notifications.md#rare-reasons-adr-0322)) stay silent until the projection is ready; notifications also need their [activation](../runbooks/airing-rarity-activation.md) (run 30 December 2026). The owner-run fill (AIR-1271, [runbook](../runbooks/airing-rarity-backfill.md), run 30 December 2026, [evidence](../evidence/air-1271-1275-airing-rarity-fill-activation-2026-12-30.md)) computes with the same writer and completes only after verification. One pass stops starting new pages after about 300 written rows or 600 statements and leaves the rest, from its stored cursor, to the next hour; `maintained_published_at` and `last_success_at` advance only when a pass is complete. Offline tests: `tests/airing-rarity-maintenance.mjs`.
