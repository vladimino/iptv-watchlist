# Letterboxd ingestion and last-good ratings

This sequence distinguishes the routine watchlist/EPG synchronization from the retired ratings-only refresh route. **A Letterboxd HTTP 403 is an observed upstream failure, not a reason to bypass the challenge.** Sources: [Letterboxd ratings contract](../reference/integrations/letterboxd-ratings.md), [last-good ADR](../adr/0018-letterboxd-last-good-ratings.md), [retirement ADR](../adr/0040-retire-ratings-only-refresh.md), [removal lookup ADR](../adr/0043-removal-rating-lookup-queue.md), [diary history ADR](../adr/0049-letterboxd-diary-viewing-history.md), [Diary-first ratings ADR](../adr/0054-diary-first-epg-ratings.md), [archive preview ADR](../adr/0066-ephemeral-letterboxd-archive-preview.md), [recent-window ADR](../adr/0067-diary-recent-window.md), [archive apply ADR](../adr/0068-letterboxd-archive-confirmed-apply.md), [Worker sources](../../src/sources.js), [enrichment API](../reference/api/enrichment.md).

```mermaid
sequenceDiagram
    autonumber
    actor Owner
    participant Sync as Worker sync pipeline
    participant LB as Letterboxd
    participant D1 as Ratings D1 (queue and Diary cursor)
    participant R2 as R2 (removal events, mirrors)
    participant Retired as Retired ratings refresh route
    Owner->>Sync: Authorized EPG/watchlist sync
    Sync->>LB: Fetch watchlist
    LB-->>Sync: Complete watchlist
    Sync->>D1: Read the Ratings authority marker, the removal queue and the Diary cursor
    alt Marker open (or no Ratings D1) and queue and cursor at schema version 2
        Sync->>R2: Removal event
        Sync->>D1: Removal references enqueued in the queue (compare-and-swap)
        Note over Sync,LB: No Diary read and no member-page lookup on this commit
    else Marker held or unreadable, or the queue or cursor is not at version 2
        Sync->>R2: Removal event, ratings marked blocked, references kept on the sync run
        Note over Sync,D1: Fail closed: no Diary, no lookup, no enqueue, no conversion, no read of stale R2 copies
    end
    Note over Sync,LB: Diary feed and member lookups belong to the ratings run
    Note over Sync,R2: A ratings failure is not an EPG failure
    Owner->>Retired: POST /api/enrichment/ratings/refresh
    Retired-->>Owner: 410 Gone, whatever RATINGS_REFRESH holds
    Note over Retired,R2: No Letterboxd request, no R2 read or write
```

The EPG commit does not read Diary and does not look up films ([ADR 0074](../adr/0074-retire-ratings-pipeline-switch.md), Accepted 2026-11-01). On supported storage (the removal queue at schema version 2 and the Diary cursor in its merge form, [ADR 0161](../adr/0161-retire-ratings-storage-migration.md)) it enqueues the removed films as references to their removal event and publishes. When the Ratings D1 authority marker is held or unreadable, or the stored state is not that form, it still publishes, writes the removal event and keeps `removalRefs` on the sync run, including references from earlier blocked commits. It does not enqueue, and nothing in the Worker converts the storage. `RATINGS_PIPELINE` is ignored. Before the removal event is written, the commit reads the confirmed ratings the fact store already holds for the removed films (a bounded read of stored facts, [evidence](../evidence/watchlist-removal-ratings-air-379-2026-11-10.md)) so a film rated earlier shows its rating at the first display; it still makes no Diary or Letterboxd request and never waits for the Ratings run.

The Diary feed read and the member-page lookups run on the separate ratings run ([scheduling](scheduling-and-orchestration.md#the-separate-ratings-pipeline), [contract](../reference/integrations/letterboxd-ratings.md#separate-ratings-pipeline)). The Diary phase is the viewing history of [ADR 0049](../adr/0049-letterboxd-diary-viewing-history.md). On a run it reads the profile RSS feed once ([ADR 0275](../adr/0275-letterboxd-diary-is-read-from-the-public-profile-rss-feed.md)), names each movie by its TMDB id (admitting an unknown one through canonical Film admission), and records a `feed_gap` when the window left a hole; `LETTERBOXD_DIARY_HISTORY` is retired and unread ([ADR 0075](../adr/0075-retire-letterboxd-diary-history-switch.md), Accepted 2026-11-01). Every resolved film of the feed becomes a watched fact, and a rating fact where an item shows a rating. The removal lookup of [ADR 0043](../adr/0043-removal-rating-lookup-queue.md) runs on that same run for films the Diary did not rate. A confirmed stored rating for a film the current Diary page did not list is not requested again, including after a new removal reference reopens the entry. A film that page lists without a rating is still looked up. A null or absent rating is not watched. `REMOVAL_RATING_LOOKUP` is retired and unread ([ADR 0077](../adr/0077-retire-removal-rating-lookup-switch.md), Proposed 2026-11-01). A rated legacy entry is linked to existing removal events of the same film id by that run, one page of `events/items/` per removal step ([ADR 0071](../adr/0071-legacy-removal-event-link.md), Accepted 2026-10-31). The EPG commit does not list those events. The 31-page public films list is not scanned.

The owner-triggered `POST /api/enrichment/ratings/refresh` of AIR-64 is **retired** ([ADR 0040](../adr/0040-retire-ratings-only-refresh.md)): it answers `410 Gone` before it parses the body, so no value of `RATINGS_REFRESH` opens it, and it neither calls Letterboxd nor touches R2. Ratings reach the view index through the EPG commit shown above, the per-film lookup and the owner edit. The objects the refresh wrote under `enrichment/ratings/` stay in R2 untouched, and `GET /api/enrichment/ratings/status` still reads them; `enabled` is always `false`. The derived view index has no writer of its own and no ratings projection (`ratings_view` is retired).

## Watched, rating and watchlist as separate facts

**Accepted ([ADR-0023](../adr/0023-letterboxd-user-facts.md), [ADR-0024](../adr/0024-letterboxd-scan-summary.md)); the routine writers always record facts, with no switch: `LETTERBOXD_FACTS` is retired ([ADR 0055](../adr/0055-retire-letterboxd-facts-switch.md)); the baseline importer is a permanent owner-only maintenance route with no switch ([ADR 0053](../adr/0053-permanent-letterboxd-baseline-import-route.md)); [ADR 0258](../adr/0258-retire-letterboxd-baseline-cli-and-http-api.md) removes the CLI remote steps and `/api/letterboxd/baseline/*`; Admin ZIP apply keeps the shared fact commit and Finds retains the verified-only offline planner; finds exclude watched and rated films by TMDB identity ([catalog API](../reference/api/catalog.md#watched-and-rated-films)); a separate display-only title exclusion ([ADR-0028](../adr/0028-finds-display-only-watched-exclusion.md); namesake guards by list tag in [ADR-0033](../adr/0033-finds-exclusion-namesake-relaxation.md)) runs on every request without a switch; `FINDS_TITLE_EXCLUSION` is retired ([ADR-0041](../adr/0041-retire-finds-title-exclusion-switch.md)).** The EPG commit no longer scans the films list ([ADR 0054](../adr/0054-diary-first-epg-ratings.md)); a stored films-list summary still acts as the floor of every later observation. Every source writes observations into one fact record per film, only a greater observation (by time, then source rank, then observation id) replaces a value, a complete scan is stored once as a summary observation, and the view index is rebuilt from the records. Contract: [Letterboxd user facts](../reference/integrations/letterboxd-user-facts.md).

```mermaid
flowchart TD
    subgraph sources["Observations"]
        export["Owner's account export<br/>accepted or inferred identities<br/>to the merge"]
        diary["Diary entry, at its watched date"]
        films["Complete public films list<br/>(no longer scanned after a commit)"]
        watchlist["Complete watchlist"]
        page["Per-film page lookup"]
        owner["Owner edit"]
    end
    gaps["403, partial scan,<br/>film absent from list"]
    merge{"Greater than the stored<br/>observation (time, source, id)?"}
    facts[("R2 fact record per film:<br/>watched, rating, watchlist,<br/>provenance")]
    keep["Keep stored value"]
    index[("Personal facts in D1:<br/>rating and watched per Film")]
    finds["Finds: exclude watched or rated;<br/>actual rating over prediction"]
    builder["Offline builder: watched films<br/>without accepted identity,<br/>unique name and year"]
    list[("R2 display-exclusion list<br/>private, placed by the owner")]
    sources --> merge
    merge -->|yes: compare-and-swap| facts
    merge -->|no| keep
    gaps -.->|not an observation| keep
    facts -->|projection| index
    index --> finds
    export -.->|no accepted identity| builder
    builder --> list
    list -.->|"read on every request:<br/>hide only, never a fact"| finds
```

An export film reaches the merge when its identity is `accepted` (verified) or, only in a plan made with `--include-inferred`, `inferred` ([ADR 0104](../adr/0104-inferred-letterboxd-identity.md)): one normalized original title with the same year that leads to exactly one stored TMDB movie, with no competing or contradicting link. An inferred identity is recorded as such on the fact record and is never shown as verified. The display-exclusion builder still reads `accepted` only. For an import plan the identity input can be a live catalog read (the D1-owned admitted catalog and link document, read once and read-only) instead of a fenced R2 snapshot, and an export film the catalog does not know can be decided by one bounded TMDB search; such a film carries `admit`, so the commit writes the existing admissions receipt before its facts and the existing enrichment projector creates the Film ([ADR 0105](../adr/0105-live-catalog-input-and-tmdb-search-admission.md)).

A fact record also carries `ratingHistory`, the append-only list of the film's rating changes, written in the same compare-and-swap as the rating; the projection does not read it ([ADR 0038](../adr/0038-durable-rating-and-prediction-lineage.md), [user facts contract](../reference/integrations/letterboxd-user-facts.md)). Unresolved export rows (no accepted identity) never reach the merge; they stay in the importer's private report until a separate identity verification. The dashed path is display-only: the offline builder writes their normalized names and years to a private list, and Finds hide a catalog film whose original title and year match it uniquely, on every request and without a switch ([ADR-0041](../adr/0041-retire-finds-title-exclusion-switch.md)). Finds read that list without writing anything, and the match never becomes a fact, a rating or an identity link ([catalog API](../reference/api/catalog.md#display-only-title-exclusion), [runbook](../runbooks/finds-display-exclusion.md)).

## Rated-only Diary ids and the Film bridge (AIR-489, [ADR 0166](../adr/0166-diary-rated-only-identity-bridge.md))

After the Diary facts are durable, an ordinary Ratings step checks up to three unbridged ids (never one of a TV item, whose Film the feed already named by its TMDB TV claim) against their own Letterboxd film page and the TMDB movie or TV document of the page's published id and, only on a unanimous result, admits the Film through the existing fenced D1 admission writer and links the verified TMDB scheme through the existing alias protocol. Unresolved or deferred ids wait in one bounded document (with their same-row slug) and are retried, even after they leave the Diary feed window, only by later ordinary Ratings runs; the rating fact and the event never wait. No new Workflow, queue, Task or authority. The diagrams above are unchanged: the added step sits inside the existing Diary phase box. Details: [Letterboxd ratings reference](../reference/integrations/letterboxd-ratings.md#rated-only-diary-ids-bounded-same-run-film-bridge-air-489-adr-0160).

## One-press archive import (AIR-1078, AIR-1079, [ADR 0292](../adr/0292-letterboxd-archive-import-is-one-server-side-job.md); closed until approved)

```mermaid
flowchart LR
  O[Owner POST] -->|flag on, checks| D[(D1: job and parsed rows)]
  D --> W[Workflow iptv-letterboxd-import]
  W -->|one batch per 200 Films| P[(Personal facts, history, viewings)]
  W -->|one film at a time| X[boxd.it, film page, TMDB]
  X --> A[unified admission]
  X -->|transport stop| Z[paused]
  T -->|resume time passed| W
  W --> S[(summary and unrecognised list)]
  T[two-minute tick] -->|dead instance| W
  R[Diary feed read] -->|takes a viewing from a day entry| P
```

Contract: [import job](../reference/integrations/letterboxd-export.md#import-job). The owner page `/admin/letterboxd` uses only this path ([the page](../reference/api/admin.md#the-import-page)). It is the only archive route: the preview and confirmed apply of ADR 0066 and ADR 0068 are deleted (AIR-1081); their stored documents and `personal_import_*` rows stay as historical evidence.

## Accepted design (not implemented): one Letterboxd Sync ([ADR 0186](../adr/0186-letterboxd-sync-and-independent-watchlist-authority.md), Accepted; not implemented)

The proposal replaces the daily Ratings run and the Watchlist fetch inside the EPG run by one Workflow that runs four Madrid slots a day (Diary and Ratings, then a complete Watchlist scan, then removal reconciliation). An incomplete scan publishes nothing and removes nothing; the last successful snapshot stays authoritative. Ratings and Watchlist keep separate outcomes and separate `lastSuccessAt`, and each run leaves one `ratings` and one `watchlist` Event. The current flows above are unchanged until a separate cutover.

## Watchlist membership projection (AIR-582, [ADR 0203](../adr/0203-watchlist-membership-letterboxd-single-writer-projection.md), Accepted)

Dormant until the owner switches the membership marker to `sync`. After that each published Watchlist version is applied to the canonical `watchlist_film` by the Letterboxd Sync itself: a fourth causal effect `membership` (in the existing effect drain, no new cron or Task) writes the added and removed ids of the version through a per-film version fence, only for a trusted canonical Film and never creating one. An id without a trusted Film goes to a durable handoff ledger and the version still drains, and so does every change beyond the first 60 of a version (one set-based statement), so a large valid diff never blocks the next scan; the next slot reconciles that ledger against the **current** snapshot. The EPG Producer no longer writes membership in that mode. The diagram is in [Film and Person lifecycle](film-person-lifecycle.md#canonical-watchlist-membership-projection-air-582-adr-0203-accepted).

## A short storage fault during a Sync slot (AIR-1054)

- A reconciliation whose step threw, and a close that failed on storage (`d1_unavailable`, or an unclassified read failure such as the Events authority marker, `step_failed`), are tried again in the same Workflow instance after 1 and then 5 minutes, never past the slot deadline. An outcome the Ratings pipeline stated itself, including an interruption, is not retried.
- A successful Watchlist scan (`committed` or `no_change`) is kept on the slot row (`watchlist_summary`, `resume: 1`) until the close. A successor series publishes that observation and applies the pending effects of the snapshot; it does not scan again, so films added by the first run stay in the Event. The film lists are bounded by the column limit while the counts stay true.
- A fault of the write that records the observation itself still leaves the successor to scan again.

## The `:30` tick: one log line and a short retry (AIR-1146)

- Every Letterboxd cron tick writes exactly one Workers Logs line `letterboxd_sync_tick`: `started`, `reason`, `stage` (the call the outcome came from: `mode_read`, `mode`, `slot_read`, `claim`, `claim_read`, `instance_status`, `recover`, `create`; `ports` when the Worker failed before `ensure`), `slot`, `series`, `attempts`, `faults` (`stage:reason` of each failed attempt that was eligible for a retry), `missed`, `delivered`, `undelivered`, `mirror`, and, only when set, `errorClass`, `missedFailed`, `deliveryFailed`. It carries no film or person id and no error message, and nothing is stored in D1 or R2. An invocation the platform kills during a pause writes no line.
- A tick that ended with `mode_unreadable`, `d1_unavailable` (almost any D1 error is classified so), `step_failed` (an unclassified throw), `status_unknown` or `create_uncertain` is tried again in the same invocation after 30 and then 90 seconds. Every other outcome is final. No retry starts past the slot window less the 5-minute deadline margin. A cron invocation may run for 15 minutes of wall time ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/#duration)).
- A retry repeats neither Event delivery nor the mirror reconcile. Recording of missed slots is repeated only while it has not succeeded.
- When the tick's own claim (or successor series) committed but its read back or the instance `create` failed, the retry recognises the row by its write id and creates the same deterministic instance id. No failure is charged and no series is added.
- If all three attempts fail, the next hourly tick behaves as before.
