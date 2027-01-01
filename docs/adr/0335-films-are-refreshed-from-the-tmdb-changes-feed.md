# ADR 0335: Films are refreshed from the TMDB changes feed, with a 90-day safety pass

**Status:** Proposed  
**Original decision date:** not decided  
**Recorded at:** 2027-01-01  
**Approval source:** not documented (the direction was chosen by the Product Owner; this record is not yet accepted)  
**Related work:** [AIR-1322](https://trello.com/c/iPCwMXm2), [AIR-822](https://trello.com/c/K3kzaO4U), [PR 2678](https://github.com/vladimino/iptv-watchlist/pull/2678)  
**Supersedes:** None. Amends in part ADR 0214, 0219 and 0321, as listed in [Amendments](#amendments-to-earlier-records)  
**Superseded by:** None

## Context

- A Film gets TMDB metadata when [Catalog Enrichment](0219-discovery-film-enrichment-and-refresh.md) has work for it: admission, an anchor change, a released protection, a recovery, or a missing Russian title or synopsis. Nothing asks TMDB again because TMDB changed. The emitter that was meant to (Discovery revalidation) never wrote a signal and is removed by the AIR-822 amendments of ADR 0219 and [ADR 0224](0224-russian-first-catalog-metadata.md) (PR 2678). This record assumes that state.
- The release recheck ([ADR 0321](0321-collections-are-derived-from-provenance-and-exclusions.md) decision 5) already visits Films on their own due time (`recheck_at` of the `release` part) and reads `/movie/{id}`, but only for the date and status, and never again once a release is confirmed.
- A completed `core`, `credits` or `localization` part stores `source_version`, a digest of what the source answered for that part (ADR 0219 decision 2).
- Measured on one day (a rough sample): of 17,047 Films with a TMDB movie id about 2,000 appear in TMDB's changes, about 650 with a meaningful change, mostly ru/en images, release dates and translations. The feed `/movie/changes` returns 100 ids a page for a window of at most 14 days.

The Product Owner chose on 2027-01-01: refresh from the changes feed daily, re-reading only changed catalog Films, plus a pass over all Films once in 90 days; a runtime sourced from Letterboxd stays.

## Decision

### 1. One recheck, one comparison

The existing `release` lane becomes the Film source recheck. No new part, table, queue, Workflow or cron.

- It requests the same full detail the producer requests, not the release-only document.
- From one answer it writes the release facts and the countries and characters (both through their existing writers) and computes the part versions with the same projection the producer stores.
- It reopens a part only when the part is `complete` or `complete_with_gaps`, its source is TMDB, and the stored `source_version` differs from the computed one. A part with no verified version in the answer is not compared. Equal parts are not touched, so unchanged credits are neither planned nor rewritten.
- The reopening is the existing `source_changed` effect (part `due`, `refresh_epoch` raised once, the Film's `plan_epoch` raised), applied directly by the lane under its lease and generation fence. No inbox signal is written: the observer and the consumer are the same process, and the signal's remembered digest would ignore a value that TMDB later reverts to.
- Every successful full TMDB answer is compared this way, including one the producer fetched for other work. `film_release.observed_at` therefore means "last compared with TMDB".
- The producer's own fetch and writers then apply the change. This costs a second request for a Film that really changed, and keeps one writer path.

A lapsed or reverted value needs no new rule: owner locks (a locked metadata dimension is not reopened), [provenance](0214-film-metadata-per-field-provenance.md) precedence, Russian-first selection, "a blank never clears" and the credit rules of [ADR 0323](0323-tmdb-film-credits-follow-the-source.md) apply unchanged. Because Letterboxd precedes TMDB, a Letterboxd runtime, like any other Letterboxd value, is not replaced.

### 2. Changes feed

- Once per completed UTC day the drainer reads `/movie/changes` from the last covered date (with one day of overlap) and matches each page of ids against trusted TMDB claims by indexed lookup.
- A matched Film's next recheck is set to now (the `release` row is created if absent). A row that is backing off after a failed answer keeps its backoff. Ids outside the catalog are discarded. Nothing is admitted from the feed.
- The cursor (covered date, window and page in progress) is the `summary_json` of one `projection_run` row of its own. The marks of a page are written before the cursor passes it; repeating a page changes nothing. A failed, unreadable or rate-limited page leaves the cursor where it is. An empty result is accepted only as a well-formed answer.
- A gap longer than 14 days is read as successive 14-day windows. A gap longer than 90 days is skipped, because the safety pass covers it. How far back TMDB serves the feed is not verified; a refused window is also left to the safety pass.
- The feed read is marking only. It runs, a bounded number of pages per drainer step, without waiting for the queue to be idle, and is a wake reason when a day is due.

### 3. The 90-day safety pass

Due is computed, not stored (observation times written before the mode is `on` count as asked, so such a Film is compared at the latest 90 days after its last release recheck): a Film with a TMDB anchor whose `film_release` row is absent or has `observed_at` older than 90 days. Once a day, with the feed, the oldest such Films, at most 500, get their recheck set to now. Films the lane would skip (removed, identity disagreement) and rows in failure backoff are excluded. The steady load is about 190 a day for all 17,047 Films, and less because changed Films are compared anyway. The daily read scans the catalog once and needs no index.

TV-anchored Films ([ADR 0328](0328-catalog-enrichment-enriches-an-admitted-tmdb-tv-film.md)) are covered by this pass and by their release rechecks only. `/tv/changes` is not read: the population is small and the feed is dominated by episode edits.

### 4. Priority and failures

- The rechecks stay the drainer's lowest priority, in the existing small batches, ordered by due time, and hold for the EPG publication as now. A reopened part is ordinary refresh work and earns no precedence over Films that lack core or over addressed obligations (ADR 0219, ADR 0281).
- Lowest priority means a busy queue delays refresh; the cursor and the marks are durable, so nothing is lost. The Russian and TV lanes below wait for the release lane to empty, by an estimated tens of minutes a day. No reserved share is added without observed lag.
- A transport failure delays due rechecks as the lane does now. A failed answer backs the row off exponentially and changes no Film value. A `not found` answer also reopens the Film's completed TMDB `core` part once, so the existing dead-id handling ([ADR 0305](0305-a-dead-tmdb-movie-id-moves-to-its-imdb-proven-successor.md)) and the `not found` stop apply.

### 5. Rollout

One flag with `off` (default), `observe` and `on`. `off`: no feed read, no safety pass, the lane behaves as today. `observe`: feed, pass and comparison run and are counted; no part is reopened. `on`: parts are reopened. Merge and deploy are inert; each change of mode is a separate owner operation.

## Estimate (not measured in production)

- TMDB requests a day: some tens of feed pages; about 2,200 rechecks (2,000 changed and up to 190 from the pass); about 650 producer fetches. At roughly a second each this is below an hour of drainer time.
- D1 a day: an unchanged recheck writes the release fact and its state row, about 15,000 written rows in all with indexes; a changed Film adds its parts' writes, by estimate 50 to 100 rows, 30,000 to 65,000 in all. Reads are in the hundreds of thousands, including one catalog scan. Both are far inside the Workers Paid allowances.
- The first cycle can reopen many more than 650: parts without a stored version, or with one from an older projection, differ once. `observe` measures this before `on`.

## Alternatives considered

- **Re-read every Film on a fixed period** (no feed): simpler, but either slow to notice a change or about 17,000 requests a day for weekly freshness. Not chosen by the owner.
- **Reopen parts for every changed id without comparing:** one request less for a changed Film, but about two thirds of the reopenings would plan and write for nothing, credits included.
- **Restore the Discovery observer:** it sees only Films Discovery happens to revisit.
- **A new refresh state table or queue:** the due time, the observation time and the part versions already exist.

## Consequences

- A TMDB change normally reaches the Film page within about two days; without a feed entry, within 90 days.
- Not covered: Person names and portraits ([ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md)); IMDb, Wikidata and Letterboxd changes; a change only of original or alternative titles, which arrive when the `core` part is reopened for another reason.
- The Russian recheck stays, since Wikidata has no place in this feed.
- Retired once `on` is accepted: the release-only TMDB request and its parser path; the rule that a confirmed release is never asked again; the absence of any time-based refresh. The release cadences stay as the faster schedule for unreleased Films. The exit condition of the old path is the removal of `off` and `observe` after acceptance.

## Recovery and migration boundary

No migration and no new table: the cursor is a row of `projection_run`, marks are `recheck_at`, versions are `source_version`, observation time is `film_release.observed_at`. Setting the flag `off` stops feed reads, marking and reopening; already reopened parts finish as ordinary work. After a code rollback the marked rows are ordinary release rechecks and the cursor row is unread. Values already replaced are not restored by a rollback; their history stays in provenance. This record authorizes no production operation or flag change.

## Amendments to earlier records

Upon acceptance:

| Record | Change |
| --- | --- |
| [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) | Its rule of no time-based upstream refresh no longer holds for TMDB data of a Film. The lane of this record is the refresh that its AIR-822 amendment (PR 2678) leaves to separate work. A comparison made by the drainer itself reopens parts without an inbox signal |
| [ADR 0214](0214-film-metadata-per-field-provenance.md) | Decision 10: a changed TMDB version found by this recheck is a refresh trigger. Comparator and locks are unchanged |
| [ADR 0321](0321-collections-are-derived-from-provenance-and-exclusions.md) | Decision 5: the release recheck reads the full detail and also compares part versions; a confirmed release is asked again by the feed or the 90-day pass |

ADR 0224 is not further amended: Discovery still observes nothing, and Catalog Enrichment applies the shared projection to its own responses.

## Evidence

- **Direction:** Product Owner, 2027-01-01, through [AIR-1322](https://trello.com/c/iPCwMXm2); no recorded acceptance of this ADR yet.
- **Implementation:** none.
- **Dated verification:** not recorded.
- **Uncertainty:** the change volume is a one-day sample; feed size, feed history depth and every cost figure are unmeasured.
