# ADR 0338: Films are refreshed from the TMDB changes feed, with a 90-day safety pass

**Status:** Accepted  
**Original decision date:** 2027-01-01  
**Recorded at:** 2027-01-01  
**Approval source:** [Controller record on PR 2706](https://github.com/vladimino/iptv-watchlist/pull/2706#issuecomment-8292790370) (option «Да, принять», 2027-01-01)  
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
- From one answer it writes the release facts and the countries and characters (both through their existing writers) and compares what the answer says with what is stored.
- A version is computed with the producer's own projection and with the anchor **stored on the part row**, exactly as the producer hashes it (a missing anchor, a `tv:` token and an anchor kept through an identity correction included). The request uses the Film's current anchor. An unchanged movie, TV Film and identity-corrected Film must each reopen nothing; this is an acceptance condition.
- It reopens a part only when the part is `complete` or `complete_with_gaps`, its source is TMDB, it is not a locked core, and the stored `source_version` differs. A part with no verified version in the answer is not compared. Equal parts are not touched, so unchanged credits are neither planned nor rewritten.
- Two facts outside the versions are compared as well. An alternative title in the answer that the Film lacks as an alias reopens the TMDB `localization` part. The core part keeps, in its `film_json`, a digest of the original title TMDB last reported: a different digest reopens `core` (the writer's ranked order and protections still decide the stored title); a missing digest is recorded and reopens nothing.
- The reopening raises `refresh_epoch` of the part and the Film's `plan_epoch`, under the lane's lease and generation fence. No inbox signal is written: the signal's remembered digest would ignore a value that TMDB later reverts to.
- The comparison never runs inside a producer step, whose plan-epoch fence it would break. When a step has finished and holds a successful full TMDB answer, the drainer compares the parts that step did not process. A step cut short is not compared; the feed or the safety pass reaches the Film later.
- The producer's fetch and writers then apply a change. A changed Film costs a second request and keeps one writer path.

### 2. A refresh reopening is not a first enrichment

Without this, a reopened `core` would make a Film with one core source "lack core": it would jump to the tier ahead of all other work (ADR 0281) and read as `not_ready`.

- The reopening sets `due_since` to now and marks the part row as a refresh in its `film_json`. The mark survives failures and repair states and is removed when the part settles, or when an anchor change or a protection release reopens the part.
- Every predicate that derives "lacks core" or readiness (drain tiers, addressed and Diary selection, readiness readers) treats a marked `core` row as an already earned terminal core. The Film stays ready and the work is ordinary refresh work.

### 3. What a refresh may overwrite

- Owner locks, [provenance](0214-film-metadata-per-field-provenance.md) precedence, Russian-first selection, "a blank never clears" and the credit rules of [ADR 0323](0323-tmdb-film-credits-follow-the-source.md) apply unchanged.
- Existing values are replaced only in provenance mode `enforce`. It is a precondition of flag mode `on`; if the provenance mode is anything else, `on` behaves as `observe`.
- The owner decided that a Letterboxd runtime stays. The comparator alone does not guarantee it: a confirmed TMDB value outranks an unattributed one and an unconfirmed Letterboxd one. Therefore a refresh-marked `core` part offers no TMDB runtime over a stored runtime that is attributed to Letterboxd, or that is unattributed on a Film with a Letterboxd anchor. A blank runtime is still filled.

### 4. Changes feed

- The drainer reads `/movie/changes` one completed UTC day at a time, with explicit start and end dates, and matches each page of ids against trusted TMDB claims by indexed lookup.
- A matched Film's next recheck is set to now only where `recheck_at` is empty or later than now; the `release` row is created if absent. A row backing off after a failed answer keeps its backoff. Unreleased Films and Watchlist Films get an earlier due time (the start of the day read), so they are rechecked first. Ids outside the catalog are discarded; nothing is admitted from the feed.
- The cursor (day and page) is the `summary_json` of one `projection_run` row of its own, written under the drainer lease and matched on its previous value. A page's marks are written before the cursor passes it. A failed, unreadable or rate-limited page leaves the cursor. A network error, a 5xx, a refused credential, a cooldown or a 429 never skips a day: the page is retried with a growing delay of up to 6 hours. Only a page TMDB keeps answering with a malformed or otherwise refused document is skipped after a few separate runs, counted and left to the safety pass. A day that is never readable therefore holds the cursor until it is 90 days old; the safety pass still covers its Films meanwhile. A failing lane, feed or safety pass keeps a persisted retry time as control state. An empty result is accepted only as a well-formed answer.
- Missed days are read in order. Days more than 90 days old are skipped. How far back TMDB serves the feed is not verified; a refused day is left to the safety pass.
- The read only marks. It runs a bounded number of pages per drainer step without waiting for an idle queue. A due feed day is runnable work for the kick, the reconcile and the parked wake, and the parked wake also includes the next `recheck_at`.

### 5. The safety pass

Due is computed, not stored: a Film with a TMDB anchor whose `film_release` row is absent, or has `observed_at` older than 90 days for a movie and **7 days for a TV-anchored Film** ([ADR 0328](0328-catalog-enrichment-enriches-an-admitted-tmdb-tv-film.md); `/tv/changes` is not read, being dominated by episode edits, and this population is small). Once a day the oldest such Films, at most 500, are marked under the same rule as the feed. Films the lane would skip (removed, identity disagreement) and rows in failure backoff are excluded. The movie load is about 190 a day at most. The daily read scans the catalog once and needs no index. Observation times written before `on` count as asked.

### 6. Priority, load and failures

- The rechecks stay the drainer's lowest priority, in the existing small batches, ordered by due time, and hold for the EPG publication. A reopened part earns no precedence over Films that lack core or over addressed obligations.
- The drainer reports the age of the oldest due recheck and the feed cursor's lag, so delay by a busy queue is visible. No reserved share is added without observed lag. The Russian and TV lanes wait for this lane, by an estimated tens of minutes a day.
- Reopenings are capped per day (provisional value 1,000, to protect the first cycle and a projection change). At the cap the lane stops until the next day and its due rows stay due.
- An upstream cooldown or `429` defers all due rechecks, as the lane does now. Any other transport outcome (a timeout, a network error, a `5xx`) defers only its own row and ends the lane for that step.
- A failed answer backs the row off exponentially and changes no Film value. The first `not found` for an anchor also reopens the Film's completed TMDB `core` part, so the dead-id handling ([ADR 0305](0305-a-dead-tmdb-movie-id-moves-to-its-imdb-proven-successor.md)) and the `not found` stop apply; the core row's `film_json` records that anchor so it is not repeated, until a successful answer clears it.

### 7. Rollout

One flag with `off` (default), `observe` and `on`. Merge and deploy are inert; each change of mode is a separate owner operation.

- `off`: no feed read, no safety pass, the lane behaves as today.
- `observe`: a separate observation cursor reads the feed, and a bounded sample of matched Films is fetched and compared. It writes only its cursor and counts: no marks, release facts, observation times or digests. The lane behaves as today.
- `on`: the feed cursor of `on` starts at the first day `observe` read (or the day of activation), so nothing seen while observing is consumed unacted.

## Estimate (not measured in production)

- TMDB requests a day: some tens of feed pages; about 2,000 rechecks of changed Films, up to about 190 from the pass plus the TV Films every 7 days; about 650 producer fetches. At roughly a second each this is below an hour of drainer time.
- D1 a day: an unchanged recheck writes the release fact and its state row, about 15,000 written rows in all with indexes; a changed Film adds its parts' writes, by estimate 50 to 100 rows. Reads are in the hundreds of thousands, including one catalog scan. Both are far inside the Workers Paid allowances.
- The first cycle can reopen many more than 650: parts without a stored version, or with one from an older projection, differ once. The daily cap bounds it; `observe` estimates it before `on`.

## Alternatives considered

- **Re-read every Film on a fixed period** (no feed): simpler, but either slow to notice a change or about 17,000 requests a day for weekly freshness. Not chosen by the owner.
- **Reopen parts for every changed id without comparing:** one request less for a changed Film, but about two thirds of the reopenings would plan and write for nothing, credits included.
- **Restore the Discovery observer:** it sees only Films Discovery happens to revisit.
- **A new refresh state table or queue:** the due time, the observation time and the part versions already exist.

## Consequences

- A TMDB change normally reaches a Film page within about two days; without a feed entry, within 90 days (7 for a TV Film).
- A later change of the version projection makes every Film differ once: parts are refetched over up to 90 days, at the daily cap.
- The full detail of a very large Film may exceed the response size limit; the recheck then fails and backs off, as the producer's own fetch would.
- Not covered: Person names and portraits ([ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md)); IMDb, Wikidata and Letterboxd changes.
- The Russian recheck stays, since Wikidata has no place in this feed.
- Retired once `on` is accepted: the release-only TMDB request and its parser path; the rule that a confirmed release is never asked again; the absence of any time-based refresh. The release cadences stay as the faster schedule for unreleased Films. The old path exits when `off` and `observe` are removed after acceptance.

## Recovery and migration boundary

No migration and no new table: the cursors are rows of `projection_run`, marks are `recheck_at`, versions are `source_version`, the refresh mark and the two small digests are keys of the part row's `film_json`, observation time is `film_release.observed_at`. Setting the flag `off` stops feed reads, marking and reopening; already reopened parts finish as ordinary work. After a code rollback the marked rows are ordinary release rechecks and the cursor rows are unread; a reopened core still due would read as lacking core under old code until it settles. Values already replaced are not restored by a rollback; their history stays in provenance. This record authorizes no production operation or flag change.

## Amendments to earlier records

Since acceptance on 2027-01-01:

| Record | Change |
| --- | --- |
| [ADR 0219](0219-discovery-film-enrichment-and-refresh.md) | Its rule of no time-based upstream refresh no longer holds for TMDB data of a Film. The lane of this record is the refresh that its AIR-822 amendment (PR 2678) leaves to separate work. A comparison made by the drainer itself reopens parts without an inbox signal. Decisions 5 and 7 (readiness and "lacks core"): a refresh reopening counts as an earned core, also for ADR 0281 |
| [ADR 0214](0214-film-metadata-per-field-provenance.md) | Decision 10: a changed TMDB version found by this recheck is a refresh trigger. Comparator and locks are unchanged |
| [ADR 0321](0321-collections-are-derived-from-provenance-and-exclusions.md) | Decision 5: the release recheck reads the full detail and also compares part versions; a confirmed release is asked again by the feed or the 90-day pass |

ADR 0224 is not further amended: Discovery still observes nothing, and Catalog Enrichment applies the shared projection to its own responses.

## Evidence

- **Direction:** Product Owner, 2027-01-01, through [AIR-1322](https://trello.com/c/iPCwMXm2). Accepted on 2027-01-01 (option «Да, принять»). On the same day the owner changed decision 4: transport failures wait instead of skipping a feed day (option «Ждать и поправить ADR»); [Controller record on PR 2706](https://github.com/vladimino/iptv-watchlist/pull/2706#issuecomment-8292790370).
- **Implementation:** AIR-1322, behind `FILM_SOURCE_REFRESH` (default `off`): [`src/film-source-refresh.js`](../../src/film-source-refresh.js), [runbook](../runbooks/film-source-refresh-activation.md).
- **Dated verification:** not recorded.
- **Uncertainty:** the change volume is a one-day sample; feed size, feed history depth and every cost figure are unmeasured.
