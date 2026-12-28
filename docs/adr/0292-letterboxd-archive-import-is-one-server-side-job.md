# ADR 0292: The Letterboxd archive import is one server-side job started by one press, with no confirmation step

**Status:** Accepted  
**Original decision date:** 2026-12-24  
**Recorded at:** 2026-12-24  
**Approval source:** [Delivery Controller record of the Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/2121#issuecomment-8031070982) (the import screens and this record accepted; a Film missing from the new archive altogether keeps its stored rating, 2026-12-24)  
**Related work:** [AIR-1076](https://trello.com/c/BOO8vzz6), [AIR-1077](https://trello.com/c/UCBj9WTV), [AIR-1078](https://trello.com/c/d3iQBtGM), [AIR-1079](https://trello.com/c/34n2ozQv), [AIR-1080](https://trello.com/c/1rocqJ9R), [AIR-1081](https://trello.com/c/7412UJD7); [PR #2117](https://github.com/vladimino/iptv-watchlist/pull/2117) (parked, folds into this work)  
**Supersedes:** When switched: [ADR 0068](0068-letterboxd-archive-confirmed-apply.md) as a whole; [ADR 0066](0066-ephemeral-letterboxd-archive-preview.md) (the preview and its no-storage rule); in part ADR 0087, 0246, 0273 and 0275, and a qualification of ADR 0192, as listed in [Amendments](#amendments-to-earlier-records)  
**Superseded by:** None

Amendment 2026-12-24 ([an empty `ratings.csv`](#amendment-2026-12-24-an-empty-ratingscsv-is-refused-when-ratings-are-stored)) adds one refusal to section 2.  
Amendment 2026-12-24 ([the progress bar](#amendment-2026-12-24-the-progress-bar-follows-the-run-time)) changes the progress screen of section 1.  
Amendment 2026-12-28 ([a Film absent from the archive loses its marks](#amendment-2026-12-28-a-film-absent-from-the-archive-loses-its-marks)), **Accepted** 2026-12-28, replaces the absent-film rule of section 4.

## Context

The archive section was designed when personal data lived in JSON objects in R2. The owner uploads the ZIP several times (preview, confirm, record), approves batches of 50 films, then presses a button once per unknown film to check its identity. The owner cannot finish this and asks for one press.

It also does not work today, as recorded on PR #2117 (synthetic tests and code reading, not run against production):

- With the published programme in D1 every preview reports drift, so no batch can be confirmed.
- In the built Worker `PersonalFacts` does not expose `validValue`, `observe` and `compareObservations`, so a fact batch fails before any write. `PersonalDiary` takes the same missing `validValue`.
- With those names patched in, a receipt reported `already_applied` with nothing written, and a 50-film batch made 1,055 D1 calls against a limit of 1,000 per invocation.

The current fact plan proposes `rating: null` for every watched film without a rating row, and an invalid or conflicting rating row is dropped from the rating set. A damaged `ratings.csv` would therefore look like removed ratings.

## Decision

### 1. What the owner does

Pick the ZIP, press **Import**, watch progress, read "finished successfully". There is nothing to confirm. Batches, identities and retries are not shown. The page uses plain words and no internal terms. Three screens:

1. **Pick:** the file, the button, and the time of the last imported archive.
2. **Progress:** ratings first, then "new films N of M". "Paused, it will continue by itself" when it is waiting. The page may be closed.
3. **Done:** counts (ratings added, changed and removed; films marked watched; viewings added; new films) and the list of films that were not recognised.

### 2. Refusals before any write

The upload is checked in full before anything is stored. It is refused, with one plain sentence, when:

- the file name does not carry the export time. The page asks for the original file. An owner-typed time is no longer accepted;
- the archive is older than the last imported one. The same archive again is allowed and changes nothing already done. "Last imported" is the newest export time of a job that started writing; it is seeded with `2026-11-08T13:55Z`;
- `watched.csv`, `ratings.csv` or `diary.csv` is missing or unreadable, or `ratings.csv` has any invalid or conflicting row. A damaged or missing `ratings.csv` never clears a rating;
- another import is running or paused. The page shows that one instead.

An invalid row in `watched.csv` or `diary.csv` skips that row and lists it at the end. `watchlist.csv` is not imported: the Watchlist keeps its own authority (ADR 0186).

### 3. One job on the server

`POST` stores a job and the parsed rows in D1 and starts a Cloudflare Workflow; `GET` reads the job state. The route keeps the Access, `Origin` and action-header checks of ADR 0068 decision 2.

- The ZIP is never stored. The parsed rows are private data, are never logged, and are deleted when the job finishes. The job summary and the unrecognised list stay.
- One job at a time. It runs with the page closed. A dead instance is restarted by the existing two-minute tick.
- Work is set-based: compare the archive with stored facts in bulk, then write only the difference. The Workflow hands over to a new instance before its D1 statement total nears the failure level, as in ADR 0094. Every step is safe to repeat.
- Phase one writes films whose identity is already known. Phase two admits the others. A failure in phase two does not undo phase one.
- A film's code and `film.id`, once proved, are remembered, so a later import does not check it again.

### 4. Ratings and watched

The export time (the archive generation time) is the `observedAt` of every rating and watched observation. The existing comparator and scan floors decide: **the newer value wins**.

- A rating row writes the rating and `watched: true`.
- A **removal** is a film that is identified, is present in `watched.csv`, has no row in an intact `ratings.csv`, and has a stored rating older than the archive. Only then is an empty rating written, with a history entry that keeps the previous value. A film with no stored rating gets no empty rating.
- A film absent from the archive altogether is left untouched and keeps its stored rating (Product Owner, 2026-12-24; replaced by the [amendment of 2026-12-28](#amendment-2026-12-28-a-film-absent-from-the-archive-loses-its-marks)).
- An equal value adds no history. Its confirmation at the export time is written in bulk, so that an older later observation cannot override it.

### 5. Viewing history, in the first version

`diary.csv` is imported, rewatches included. Its URI names the diary entry, not the film, so a row is joined to a film by exact name and year against the rows of the **same** archive. No match or more than one match lists the row at the end. This join never creates an identity.

The export carries no viewing id, while the RSS read stores entries by viewing id. Deduplication is by film and watched date:

- Let *m* be the number of diary rows for a film and date, and *n* the number of viewings already stored for them. If *m* > *n*, a day entry (`identity_date`, key `day:code:<code>|<date>`) holds the *m* − *n* others; an existing day entry is raised. Otherwise nothing is written. A count is never lowered, so a repeated or later import adds nothing twice.
- The entry's `observed_at` is the watched date. A viewing never derives a rating or a watched fact (ADR 0246 decision 8). A day entry holding one row keeps its rating and rewatch mark; with several unnamed viewings the rating is empty and unprovable marks are unknown.
- **Changed RSS rule.** A feed item with a new viewing id for a film and date that have a day entry takes one viewing over from it, in the same batch (the day entry loses one and is removed at zero), instead of the conflict of ADR 0275 decision 3. Without this, the first feed read after an import would refuse the very viewing it already has. If the item was in fact a second viewing logged after the export, the count is one short until the next import.

The existing `personal_viewing` schema holds these entries. The import does not move the Diary cursor.

### 6. Films missing from the catalog

Every film of the archive that is not yet identified is admitted automatically, watched-but-unrated films included. The existing identity proof (the `boxd.it` code, the Letterboxd film page, TMDB) and the one Film admission apply unchanged, TV rules included. A title and year alone admit nothing. An ambiguous, unproven or unfetchable film is not admitted and is listed at the end; it does not stop the job.

Letterboxd is asked one film at a time, with a pause between requests. A cooldown, 403, 429, challenge or unavailable TMDB **pauses** the job; it continues by itself after the cooldown and the film is not counted as unrecognised. The `letterboxd` cooldown is shared with the RSS and Watchlist reads.

### 7. Storage

One additive migration: the job, its rows, the code-to-`film.id` relation, and the seed of section 2. It follows the global D1 delivery rules: no reserved number, owner approval before the numbered merge, a separate apply.

### Amendments to earlier records

Accepted with this record and effective on the switch of the delivering slice; until then the runtime behaviour those records describe is unchanged. The records carry the cross-reference lines.

| Record | Change |
| --- | --- |
| ADR 0066 | The read-only preview is retired. Parsed archive rows are stored in D1 for the life of a job. The ZIP is still never stored; the limits and the reader are retained |
| ADR 0068 | Superseded: confirm and record requests, batches of 50, ZIP re-upload and owner-typed export time are retired. Its browser credentials check is retained |
| ADR 0087 | No owner step per identity. Watched rows without a rating are a Film source. The identity evidence rules and "a title and year accept no identity" are retained |
| ADR 0192 | Its decision stands: there is no rollback. Removals and admissions now happen without a per-batch confirmation, so a mistake is still repaired case by case |
| ADR 0246 | The export also writes viewing entries and rating removals. The import intent, chunk and receipt records stop being written; their tables are not dropped here. One writer, comparator, history and `film.id` at write are retained |
| ADR 0273 | The S8 preview is retired instead of accepted: S9 waits for the acceptance of this import and the removal of the old flow |
| ADR 0275 | Decision 3 changes as in section 5 |

### Delivery

| Slice | Card | Content |
| --- | --- | --- |
| S1 | AIR-1076 | Inert engine: parse, refusals, merge rules |
| Schema | AIR-1077 | Migration and apply |
| S2 | AIR-1078 | Job, Workflow, facts and history, API; the bundle defect of PR #2117 |
| S3 | AIR-1079 | Automatic admission |
| S4 | AIR-1080 | New screen; first real import |
| S5 | AIR-1081 | Delete the old flow |

The first real production import needs its own owner approval. This record authorizes no migration, upload, live request or production write.

## Alternatives considered

- **Keep the flow and fix its defects.** PR #2117 fixes the drift only. The owner rejected the multi-step flow itself.
- **The browser drives the batches.** The page would have to stay open. Not chosen.
- **Import the viewing history later.** Recommended during preparation; the owner chose to include it in the first version.
- **Keep the ZIP in R2 for the job.** It would store the whole private archive, more than the job reads. Not chosen.

## Consequences

- One press replaces many. Nothing is reviewed before it is written, and there is no undo. Rating history keeps previous values.
- The first import may admit many Films and take hours. They enter the enrichment queue, where films without core go first (ADR 0282).
- A Letterboxd stop during an import also delays the RSS and Watchlist reads, through the shared cooldown.
- A blocked Letterboxd can keep a job paused for a long time, and no newer archive starts meanwhile.
- An interrupted job leaves a partly imported archive until it resumes. Because it has started writing, an older archive is refused.

## Recovery and migration boundary

Reverting code restores earlier behaviour but not data: facts, removals, viewings and admitted Films remain. The migration is additive. Old routes are deleted only after the new import is accepted. Production import, live probes, migration merge and apply each need their own approval.

## Evidence

- **Original decision:** [Delivery Controller record of 2026-12-24](https://github.com/vladimino/iptv-watchlist/pull/2121#issuecomment-8031070982).
- **Implementation:** none.
- **Dated verification:** not recorded. The defects in Context are from [PR #2117](https://github.com/vladimino/iptv-watchlist/pull/2117).
- **Uncertainty:** whether the Worker receives Letterboxd film pages (the Diary page has been challenged); the size of the first import; the content of `diary.csv` in the owner's real export (the URI meaning follows the [export contract](../reference/integrations/letterboxd-export.md)); the pacing value, set in S3.

## Follow-ups

The six cards above. Dropping the retired `personal_import_*` tables would be a separate migration.

## Amendment 2026-12-24: an empty `ratings.csv` is refused when ratings are stored

**Status of this amendment:** Accepted 2026-12-24 (owner: refuse such an archive)  
**Approval source:** [PR 2127 decision comment](https://github.com/vladimino/iptv-watchlist/pull/2127#issuecomment-8032730878)

Under section 4 a `ratings.csv` with a header and no rows is intact, so it would clear the stored rating of every Film in `watched.csv`. This amendment adds one refusal to section 2: **such an archive is refused, before any write, when ratings are already stored.** The plain sentence is of the same kind as for a damaged archive. With no stored rating the archive is accepted. The rest of the decision stands.

## Amendment 2026-12-24: the progress bar follows the run time

Owner feedback after the first import: the bar showed about 90% while 39 of 238 films were checked. Checking takes nearly the whole run and the ratings take seconds. On the progress screen of section 1 the bar now gives identification and ratings the first 5% and the film checks the other 95%; with nothing to check it is full after the ratings. It never goes back within a job. The row "new films N of M" reads «Проверяем фильмы», because M counts the films that need an identity check, not the films that turn out new. The done screen keeps «Новые фильмы».

## Amendment 2026-12-28: a Film absent from the archive loses its marks

**Status of this amendment:** Accepted 2026-12-28 (owner decision in chat)  
**Approval source:** [Controller record on PR 2466](https://github.com/vladimino/iptv-watchlist/pull/2466#issuecomment-8147614972)  
**Related work:** [AIR-1224](https://trello.com/c/etbEEFCI)

The owner's words: the Letterboxd archive is at present the fullest source of their ratings and viewings, the site is a shell over it, and no independent management of viewings and ratings is planned; so a film that the imported archive does not hold with a rating and a viewing must not have those marks on the site. This replaces the rule of section 4 and of the decision of 2026-12-24 that such a Film keeps its rating.

**Decision.**

1. As the last step of a job that dealt with every film, a Film that the archive does not hold loses its rating, its watched mark and its Diary viewings, whatever source wrote them, including a mark pressed on the site. A failed or unfinished job removes nothing.
2. Absence is absence from the archive, never a failure to recognise. A Film is held by the archive when a row of the job was written to it, a claim or remembered code names one of the archive's codes (followed through merges), or one of its viewings names such a code.
3. Fail closed. A Film is also left as it is when an entry of the archive that was not recognised could be it: the entry led to the Film's TMDB id, or matches its name and year (one year apart or unknown counts); for a Film without a trusted Letterboxd code, any such entry of a compatible year is enough. These Films are listed on the result screen.
4. Nothing is removed at all when `watched.csv` has no film or an invalid or conflicting row, or `diary.csv` has a row that cannot be read.
5. A Film with a mark, floor or viewing learned or written at or after the export time is left as it is.
6. A removed rating is a new observation of the export time, so the rating history keeps the previous value. The job's retained list records, per Film, the previous rating, watched mark and viewing rows.
7. The result screen gives the number and the names of the Films whose marks were removed; a job that fails part way shows those already cleared.
8. A limit against a wrong or partial archive: when the Films to clear, counted over the whole set before the first is cleared, are more than the larger of 50 and 5% of the Films that hold a mark, nothing is removed and the screen says so.
9. Nothing is removed when the user name in the export file name differs from the configured `LETTERBOXD_USERNAME` (compared without case; no check when it is not configured).

**Unchanged.** A Film that the archive holds follows sections 4 and 5, including that a viewing count is never lowered. No schema change and no flag.

**Consequences.** The first import after delivery removes the marks without asking. Undoing it needs the retained records; a code revert restores nothing. An entry that stays unrecognised for good can keep the marks of a few Films. «Убрать из каталога» becomes possible for a cleared Film.
