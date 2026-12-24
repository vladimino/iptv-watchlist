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

After the Diary facts are durable, an ordinary Ratings step checks up to three unbridged ids against their own Letterboxd film page and the TMDB movie or TV document of the page's published id and, only on a unanimous result, admits the Film through the existing fenced D1 admission writer and links the verified TMDB scheme through the existing alias protocol. Unresolved or deferred ids wait in one bounded document (with their same-row slug) and are retried, even after they leave the Diary feed window, only by later ordinary Ratings runs; the rating fact and the event never wait. No new Workflow, queue, Task or authority. The diagrams above are unchanged: the added step sits inside the existing Diary phase box. Details: [Letterboxd ratings reference](../reference/integrations/letterboxd-ratings.md#rated-only-diary-ids-bounded-same-run-film-bridge-air-489-adr-0160).

## Owner archive preview (no write)

**Accepted ([ADR 0066](../adr/0066-ephemeral-letterboxd-archive-preview.md)).** A caller of the preview route checks an account export without writing; no admin page calls it. The archive travels in one same-origin POST under the existing Access session, lives only in that request and is never stored; the Worker reads single named R2 objects through a get-only wrapper and answers with a bounded proposal. There is no apply step on this path. A confirmed write is a later request, below, and the CLI import stays the separately approved [baseline route](../runbooks/letterboxd-baseline-import.md). Contract: [admin API](../reference/api/admin.md#letterboxd-archive-preview-post-apiadminletterboxd-archivepreview).

```mermaid
sequenceDiagram
    autonumber
    actor Owner
    participant Page as Caller<br/>(no admin page)
    participant Access as Cloudflare Access
    participant Worker as Worker preview route
    participant R2 as Authoritative R2
    Owner->>Page: Choose the export ZIP, click «Проверить архив»
    Page->>Page: Local checks: .zip name, at most 10 MiB, export time
    Page->>Access: POST multipart, same origin, session cookie
    Access->>Worker: Owner request
    Worker->>Worker: Origin, type, length, one preview per isolate
    Worker->>Worker: Read ZIP in memory within limits,<br/>parse the four CSV files, SHA-256
    alt Refused (too large, bomb, bad CSV, export time)
        Worker-->>Page: 4xx code, nothing read from R2
    else Archive readable
        Worker->>R2: get: programme, metadata, ratings, links,<br/>scan summaries, this archive's receipt
        Worker->>R2: get: at most 300 fact-record GETs<br/>(a redirect hop counts)
        Worker->>Worker: Match, then per-fact outcome<br/>with the import's merge rules
        Worker->>R2: get again: the same keys' ETags
        Worker-->>Page: Bounded proposal, writes false, no-store
    end
    Page-->>Owner: Freshness, totals, conflicts, adds, updates, held
    Note over Worker,R2: No put, delete or list, no log,<br/>no outbound fetch, nothing kept after the response
    Note over Page: Clearing the page or leaving it drops the answer.<br/>Recording a batch is a separate request
```

The preview's baseline is always `unknown`: the import stores per-chunk receipts and no summary, so the answer only says whether **this** archive's receipt exists. «Нужен свежий архив» appears only when the export is older than the data health threshold or a compared film has a newer rating in R2. When `ratings.csv` is missing, or the match or the proposal is not complete, and nothing proven requires a new archive, the page says the comparison is incomplete and rating freshness is not confirmed. A positive sentence covers only the films that were checked. A green freshness sentence is not permission to write.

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

Contract: [import job](../reference/integrations/letterboxd-export.md#import-job). The owner page `/admin/letterboxd` uses only this path ([the page](../reference/api/admin.md#the-import-page)). The preview and confirmed apply routes below still exist and have no page.

## Confirmed archive apply

**Accepted ([ADR 0068](../adr/0068-letterboxd-archive-confirmed-apply.md)).** This is not the preview path above. After the owner has read the proposal, two further requests can record one chunk of films the preview fully compared, at most 50. Each request uploads the ZIP again. The first stores only the issued confirmation. The second is the only one that calls the baseline commit. There is no rollback: the baseline rollback, the per-film unlink and the archive rollback capability are retired ([ADR 0192](../adr/0192-retire-view-index-selector-and-raw-object.md)), and a later correction is a separate forward operation. The archive is still stored nowhere. A rating row is a watched and rated fact whether or not the diary lists that film. A newer stored fact is kept.

```mermaid
sequenceDiagram
    autonumber
    actor Owner
    participant Page as Caller<br/>(no admin page)
    participant Access as Cloudflare Access
    participant Worker as Worker apply routes
    participant R2 as Authoritative R2
    participant D1 as Authoritative D1<br/>(Personal facts)
    Owner->>Page: After the preview, click    Owner->>Page: After the preview, click «Подтвердить партию N»
    Page->>Access: POST apply-confirm, same ZIP, same origin, session cookie
    Access->>Worker: Owner request
    Worker->>Worker: Assertion present, Origin, action header,<br/>then the preview's ZIP limits
    Worker->>Worker: Re-parse, check SHA-256, export time,<br/>plan hash and programme pin
    alt Drift, pin, plan or fingerprint differs
        Worker-->>Page: 409, no action record, no fact write
    else The compared chunk still matches
        Worker->>R2: put only the issued confirmation
        Worker-->>Page: writes false
    end
    Owner->>Page: A separate click, «Записать партию N»
    Page->>Access: POST apply, same ZIP and the issued confirmation
    Access->>Worker: Owner request
    Worker->>R2: get the stored confirmation
    alt An action receipt is already stored
        Worker-->>Page: replay, writes false
    else This plan's intent or receipt is already open
        Worker->>R2: resume that baseline intent
        Worker->>R2: put the action receipt
        Worker-->>Page: written, already applied, or skipped because newer
        Note over Worker,R2: Own fact writes are not a new scope.<br/>A newer unrelated observation is kept
    else The fresh comparison still matches
        Worker->>R2: mark the action running
        Worker->>R2: baseline commit of this chunk:<br/>intent, facts, receipt
        Worker->>D1: write the Personal facts<br/>(views attach them at read)
        Worker->>R2: put the action receipt beside it
        Worker-->>Page: written, already applied, or skipped because newer
    else The fresh comparison no longer matches
        Worker-->>Page: refusal, no fact write
    end
    Note over Worker,R2: The ZIP is not stored. Confirm never starts the commit.<br/>A running commit with no receipt resumes its own plan, not a fresh scope
    Note over Page: The preview request above is unchanged and still writes nothing
```

## Accepted design (not implemented): one Letterboxd Sync ([ADR 0186](../adr/0186-letterboxd-sync-and-independent-watchlist-authority.md), Accepted; not implemented)

The proposal replaces the daily Ratings run and the Watchlist fetch inside the EPG run by one Workflow that runs four Madrid slots a day (Diary and Ratings, then a complete Watchlist scan, then removal reconciliation). An incomplete scan publishes nothing and removes nothing; the last successful snapshot stays authoritative. Ratings and Watchlist keep separate outcomes and separate `lastSuccessAt`, and each run leaves one `ratings` and one `watchlist` Event. The current flows above are unchanged until a separate cutover.

## Watchlist membership projection (AIR-582, [ADR 0203](../adr/0203-watchlist-membership-letterboxd-single-writer-projection.md), Accepted)

Dormant until the owner switches the membership marker to `sync`. After that each published Watchlist version is applied to the canonical `watchlist_film` by the Letterboxd Sync itself: a fourth causal effect `membership` (in the existing effect drain, no new cron or Task) writes the added and removed ids of the version through a per-film version fence, only for a trusted canonical Film and never creating one. An id without a trusted Film goes to a durable handoff ledger and the version still drains, and so does every change beyond the first 60 of a version (one set-based statement), so a large valid diff never blocks the next scan; the next slot reconciles that ledger against the **current** snapshot. The EPG Producer no longer writes membership in that mode. The diagram is in [Film and Person lifecycle](film-person-lifecycle.md#canonical-watchlist-membership-projection-air-582-adr-0203-accepted).

## A short storage fault during a Sync slot (AIR-1054)

- A reconciliation whose step threw, and a close that failed on storage (`d1_unavailable`, or an unclassified read failure such as the Events authority marker, `step_failed`), are tried again in the same Workflow instance after 1 and then 5 minutes, never past the slot deadline. An outcome the Ratings pipeline stated itself, including an interruption, is not retried.
- A successful Watchlist scan (`committed` or `no_change`) is kept on the slot row (`watchlist_summary`, `resume: 1`) until the close. A successor series publishes that observation and applies the pending effects of the snapshot; it does not scan again, so films added by the first run stay in the Event. The film lists are bounded by the column limit while the counts stay true.
- A fault of the write that records the observation itself still leaves the successor to scan again.
