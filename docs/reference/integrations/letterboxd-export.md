# Letterboxd account export — parsing and matching contract

The owner can download a Letterboxd account export (a ZIP of CSV files). [`src/letterboxd-export.js`](../../../src/letterboxd-export.js) parses it and [`src/letterboxd-match.js`](../../../src/letterboxd-match.js) matches its rows with films stored in a production R2 snapshot. Both modules are pure: they read no file, storage or network. The Worker bundles them unchanged (`scoped` as `LetterboxdExport` and `LetterboxdMatch`) for the owner's [archive preview](#in-the-worker); offline, the same files are imported directly. The operator procedure is the [reconciliation runbook](../../runbooks/letterboxd-export-reconciliation.md). This contract does not import ratings, change the watchlist or write R2; it only describes what an offline comparison may conclude.

## Files read

| File | Columns required | Use |
| --- | --- | --- |
| `watched.csv` | `Date`, `Name`, `Year`, `Letterboxd URI` | The watched set. `Date` is kept as `watchedDate` |
| `ratings.csv` | the same plus `Rating` | The rated set and the half-star rating |
| `watchlist.csv` | `Date`, `Name`, `Year`, `Letterboxd URI` | The export watchlist |
| `diary.csv` | the same plus `Rating`, `Watched Date` | Auxiliary: rows are validated and counted only. Its URIs are links to diary entries, not to films, so they never join the other sets |

Other export content (`profile.csv`, comments, reviews, likes, lists, the `deleted/` and `orphaned/` folders) is never opened. A missing `ratings.csv`, `watchlist.csv` or `diary.csv` is reported as `missing_file:<name>`; a missing `watched.csv` stops the run.

## Row rules

- CSV follows RFC 4180: comma separators, LF or CRLF records, a UTF-8 byte-order mark is ignored, double-quoted fields may hold commas, `""` and newlines. A quote inside an unquoted field, text after a closing quote or an unterminated quote is a malformed file and stops the run with the file name and record number.
- `Letterboxd URI` must be exactly `https://boxd.it/<code>` with an alphanumeric code; otherwise `invalid_uri`. The export carries no Letterboxd slug and no TMDB id.
- `Year` is four digits or empty (`missingYear` is counted); anything else is `invalid_year`. `Date` and `Watched Date` are calendar dates `YYYY-MM-DD` or empty, otherwise `invalid_date`.
- `Rating` is a half star from 0.5 to 5; anything else (including 0) is `invalid_rating`.
- A row with another number of cells than the header is `column_count`; an empty name is `missing_name`.
- Within one file a code is kept once. An identical repeated row is a `duplicate`. The same code with a different name, year or rating is a `conflict`, and the code is withheld from that file.

Derived sets, by code: `watched`, `rated`, `watchedUnrated` (watched minus rated), `ratedNotWatched`, `watchlist`, `watchlistWatched` (watchlist ∩ watched). One film record per code takes its name and year from the first of watched, ratings, watchlist; a code whose name or year differs between files is counted in `crossFileMismatches`.

## What the snapshot can contribute

| Snapshot object | Contribution to the index |
| --- | --- |
| `watchlist.json`, `programme.json` | Stored Letterboxd ids (`films[].id`, the `lid` of the watchlist page), titles, original titles, aliases, year, TMDB id when present |
| `metadata.json` | The Letterboxd metadata cache keyed by the same id: titles, aliases, year and the TMDB id read from the film page |
| `enrichment/ratings/published.json` → `enrichment/ratings/generations/<id>.json` | The Letterboxd ids of every film on the public films list with the rating seen there (`ratings: {id: rating or null}`), only when the pointer is projected |
| The D1-derived view index (`--view-index-d1 <file>` from `scripts/view-index-d1-export.mjs`; the raw `enrichment/view-index.json` of a snapshot is stale and is not an input) | `actualRating` per stored id, for Letterboxd ids and catalog ids |
| `epg/discovered-films.json` | Catalog films. Only records whose `canonicalIdentity` is `tmdb:<tmdbId>` count; an observation key without a verified identity is not a film |

## Methods and statuses

Every film gets exactly one record, ordered by code.

| Status | Method | When |
| --- | --- | --- |
| `accepted` | `lid_exact` | The export code equals a stored Letterboxd id **and** the stored data corroborates it: the export name equals a stored title, original title or alias of that id, and the stored year (if any) is within one year of the export year |
| `accepted` | `tmdb_verified` | As `lid_exact`, and that id carries exactly one stored TMDB id that equals a verified catalog record; the record lists the catalog id `tmdb_<n>` |
| `provisional` | `lid_exact` or `tmdb_verified` | The export code equals a stored id that carries no stored title (for example an id known only from a ratings generation, or only a year): code equality alone is not corroborated (`code_uncorroborated`). Never accepted; manual review |
| `candidate` | `title_year` | The code is not a stored id, and the normalized name equals a stored title, original title or alias of exactly one film within one year (`identity_unverified`), or the export year is missing (`missing_year`). An agreeing rating (`rating_agrees`) or the title on both watchlists (`watchlist_member`) is recorded as evidence but proves nothing about the Letterboxd identity. Never accepted |
| `inferred` | `title_year_unique` | Only with the AIR-388 policy switched on ([ADR 0104](../../adr/0104-inferred-letterboxd-identity.md)): the export year is present and equals a stored year, the normalized name equals the stored **original** title of exactly one TMDB movie (one identity among all matching records), no other export code claims that movie, no stored link joins it to another Letterboxd id or this code to another TMDB id. It is recorded as `inferred`, never reported as verified, and `accepted` is unchanged. Off by default: without the switch the same film is a `candidate` (`identity_unverified`) |
| `ambiguous` | none | More than one film fits the title within the year window (remakes in adjacent years, shared aliases), or the export year is missing and the title names several films. Never accepted |
| `conflict` | `lid_exact` or none | The code equals a stored id whose stored year is more than one year away (`stored_year_disagrees`) or whose stored titles do not include the export name (`stored_title_differs`), or the stored id carries two different TMDB ids |
| `unmatched` | none | No stored id and no stored title fits |

The index of a reconciliation or plan is built from a fenced snapshot, or, for `plan --catalog-dir`, from a live catalog directory ([ADR 0105](../../adr/0105-live-catalog-input-and-tmdb-search-admission.md)): the admitted catalog is the `current` movie rows of D1 `discovery_admission`, not the R2 object `epg/discovered-films.json`, which stopped moving on 2026-11-04. For an export film with no stored title, `scripts/letterboxd-tmdb-search.mjs` applies the same rule to one TMDB `search/movie` answer (one movie, original title equal, year equal); that result is an input of the plan, never a stored match. The results file is bound to the export digest and one catalog read; for a newer read, `letterboxd-tmdb-search.mjs rebase` re-judges each recorded decision offline against the new catalog, keeps the request total and the original provenance, and never searches again (ADR 0105, decision 6).

Title normalization is Unicode NFKC, lower case, `ё` as `е`, and every run of non-letters and non-digits as one space. Two stored records with the same TMDB identity are one film, so a watchlist film and its catalog record never make a title ambiguous. A rating difference never decides a status: on a corroborated id match it does not block acceptance (the owner may have re-rated since the generation) but is counted. Only `accepted` records, and `inferred` records in a plan made with `--include-inferred`, are fit for a later import. With the policy on, a title match that is not inferred stays a `candidate` with one review reason: `year_drift` (the year differs by one), `alias_title_only` (the name is an alias or localized title, not the original), `tmdb_linked_elsewhere`, `tmdb_duplicate_in_export` (two export codes, one movie), `tmdb_already_accepted`, `no_tmdb_id`, or `missing_year`; `provisional`, `candidate`, `ambiguous` and `conflict` records need the owner's manual review.

## Whether the export code is the stored Letterboxd id

The watchlist parser stores `data-postered-identifier.lid` as the film id, and the films-list parser keys ratings generations by the same `lid`. The export carries `boxd.it` short codes. Whether a code equals the `lid` cannot be decided from code alone; the report's `lidHypothesis` judges it from a snapshot:

| Verdict | Meaning |
| --- | --- |
| `supported` | Some codes equal stored ids, none of those disagree on year or rating, and no export film matched by title alone a stored id that no export code equals |
| `refuted` | No code equals a stored id while titles do match stored ids |
| `mixed` | Both exact id matches and title-only matches to stored ids no code equals, or disagreements |
| `inconclusive` | The snapshot holds no Letterboxd id |

A title match to a stored id that another export code already equals is a second film with a similar title (a remake or namesake); the report counts it as `titleYearOnCodeMatchedLid` and it does not weaken the verdict. `titleYearOnStoredLid` counts only title matches to stored ids no code claims.

Until a snapshot verdict is `supported`, treat `lid_exact` counts as an observation about this one snapshot, not as a general rule.

## Identity from the Letterboxd film page

A film the matcher leaves unresolved can get its identity only from the Letterboxd film page its own export code leads to. [`src/letterboxd-identity.js`](../../../src/letterboxd-identity.js) decides it; it is pure and receives the page evidence, the reconciliation rows and the identities already imported. The page is read with `parseFilm` of [`src/sources.js`](../../../src/sources.js), the parser the Worker's metadata cache uses, so the resolver trusts nothing the Worker does not already trust. The operator command and network policy are in the [reconciliation runbook](../../runbooks/letterboxd-export-reconciliation.md#identity-from-film-pages).

**Queue.** Every `match` row that is not `accepted`, whose code is a valid export code and is not already an imported Letterboxd id (`lid` of a baseline import plan item), in this order: `candidate`, `ambiguous`, `unmatched`, then any other status; by code within a group.

**Evidence of one page.** The shortlink `https://boxd.it/<code>` is followed hop by hop; a hop may only go to `https://boxd.it` or `https://letterboxd.com`, and the last one must be a film page `https://letterboxd.com/film/<slug>/` answering 200. From that page the resolver keeps: the code of `<link rel="shortlink">` when present (extra `rel` tokens, a trailing slash and a protocol-relative href are the same code), the path of `<link rel="canonical">`, every `data-tmdb-id` and `data-tmdb-type`, the film name and alternative titles from `parseFilm`, and the release year from `og:title` and the JSON-LD `releasedEvent`. If the shortlink tag is absent, the hop itself is the code proof for that request (`redirectCode`). It keeps no HTML.

**Decisions.**

| Decision | When |
| --- | --- |
| `accepted` (method `letterboxd_page`) | Every queued film is observed (the run is final) and every check below passes: the shortlink code equals the export code, or the observation carries `redirectCode` equal to the export code when the tag is absent; the canonical path, if present, is the landing path; exactly one TMDB id of type `movie`; the normalized export name equals the page's film name; the export and page years are equal, or the page shows no year ([ADR 0277](../../adr/0277-a-letterboxd-movie-page-without-a-year-admits-on-one-tmdb-movie-and-an-agreeing-title.md)); and no cross-film check fires |
| `provisional` | Every check passes, but some queued film is not observed yet (`queue_incomplete`). It carries no TMDB id and is not fit for an import: a film observed later can still make it a `duplicate_tmdb` conflict or a `same_title_year` review |
| `conflict` | A contradiction: `shortlink_mismatch`, `canonical_mismatch`, `tmdb_multiple` (two TMDB ids on one page), `title_differs`, `year_disagrees` (more than one year apart), `tmdb_already_imported` (the TMDB id belongs to an imported film), `duplicate_tmdb` (two queued codes land on one TMDB id; both are conflicts) |
| `owner_review` | Missing or weak evidence: `shortlink_missing`, `tmdb_missing`, `tmdb_not_movie`, `tmdb_type_missing`, `title_missing`, `title_alias_only` (the export name is only an alternative title), `year_off_by_one`, `page_year_inconsistent`, `export_year_missing`, `ledger_candidate_differs` (the title/year candidate pointed at a stored film with another TMDB id: a remake or namesake), `ledger_ambiguous`, `same_title_year` (another queued export film has the same normalized name and year), and the page outcomes `not_found`, `redirect_off_site`, `not_film_page`, `too_many_redirects`, `unexpected_status`, `unparsable_page` |
| `pending` | Not observed yet (`not_fetched`) or the fetch failed within its retry bound (`fetch_failed`) |

Title normalization is the matcher's. Cross-film checks look at every observed film, so a decision can change while the queue is incomplete. Decisions are final only when the report says `final: true`, that is, no queued film is `pending`; `accepted` exists only then. A run bounded to the priority wave (`candidate` and `ambiguous`) reports that wave as observed in `progress` but decides it provisionally; the later `unmatched` films are still compared with it before anything is accepted. An `accepted` decision is an identity proposal for a later, separately approved import; nothing here writes facts.

## In the Worker

The [archive import](#import-job) applies this contract to a ZIP the owner uploads; the ZIP is never stored. The preview and confirmed apply that did so before are deleted (AIR-1081, [ADR 0292](../../adr/0292-letterboxd-archive-import-is-one-server-side-job.md)).

- **ZIP.** [`src/letterboxd-zip.js`](../../../src/letterboxd-zip.js) uses Node's `Buffer` and `zlib` and stays offline. The Worker uses [`src/domain/letterboxd-archive-zip.js`](../../../src/domain/letterboxd-archive-zip.js), on Web APIs only, with hard limits on size, entries, ratio and rows ([archive limits](../api/admin.md#archive-limits)). For an archive within those limits it returns the same four texts, SHA-256 and export time as the offline reader; tests pin the equivalence.

## The one-press import

[`src/domain/letterboxd-archive-import.js`](../../../src/domain/letterboxd-archive-import.js) holds the parsing, refusal and merge rules of the new archive import (AIR-1076, [ADR 0292](../../adr/0292-letterboxd-archive-import-is-one-server-side-job.md) sections 2, 4 and 5). It is pure, and the Worker bundles it as `LetterboxdArchiveImport`; the [import job](#import-job) calls it.

**Export time.** Only from the file name; a browser copy suffix such as ` (1)` is accepted.

**Refusals** (code; nothing is written): `import_running`; `export_time_missing`; `archive_older` (older than the last imported archive; the same one is accepted); `last_import_unreadable`; `archive_unreadable` (the ZIP limits above, or a malformed CSV or missing column); `file_missing` (`watched.csv`, `ratings.csv` or `diary.csv`); `ratings_invalid` (any invalid or conflicting row of `ratings.csv`); `ratings_empty` (`ratings.csv` has a header and no rows while ratings are stored; the caller passes `ratingsStored`, taken as true unless false). `watchlist.csv` is not imported. An invalid row of `watched.csv` or `diary.csv` is skipped and listed; a code with two different names or years in `watched.csv` is withheld and listed.

**Merge.** The export time is the `observedAt` of every rating and watched observation, and the [user facts](letterboxd-user-facts.md) comparator and scan floors decide. A rating row writes the rating and watched. A rating is cleared only for an identified Film that is in `watched.csv`, has no rating row under any of its codes, and has a stored rating older than the archive. A Film absent from the archive is untouched by the merge; its marks are removed at the [end of the job](#films-the-archive-no-longer-holds). A newer observation of an equal value is a confirmation without history; a stored empty rating older than the archive is confirmed the same way. Two codes of one Film with different ratings write no rating and are reported.

**Viewings.** A `diary.csv` row is joined to a film by exact name and year against `watched.csv` and `ratings.csv` of the same archive; no match, several matches or an empty `Watched Date` list the row. `Rewatch` is optional: without the column the mark is unknown. With *m* rows and *n* stored viewings for a Film and date, a day entry `day:code:<code>|<date>` takes *m* − *n* when positive (an existing day entry is raised); a count is never lowered. A rating or rewatch mark that cannot be attributed to one viewing is empty or unknown. The feed read takes these viewings over ([Diary history](letterboxd-diary-history.md)).

### Import job

[`src/letterboxd-archive-job.js`](../../../src/letterboxd-archive-job.js) (AIR-1078, AIR-1079; ADR 0292 sections 3 and 6). Routes: [Admin API](../api/admin.md#letterboxd-archive-import-post-and-get-apiadminletterboxd-archiveimport).

**Closed by default.** `LETTERBOXD_ARCHIVE_IMPORT` must be exactly `on` ([feature flags](../feature-flags.md)). Otherwise the POST stores and starts nothing the two-minute tick reads nothing and the next step of a running job reads and writes nothing. The screen of the route is [`/admin/letterboxd`](../api/admin.md#the-import-page).

**Start.** The archive is checked in full, then the job, its film rows (with their diary viewings) and the skipped rows are stored in one batch and the Workflow `iptv-letterboxd-import` is started. The ZIP is not stored. Stages A and B of Personal must be open.

**Run.** First step: a film is identified by the trusted, uncontested `letterboxd` claim of its `boxd.it` code, or by `letterboxd_film_code` when no claim names the code. A code that is claimed but contested or untrusted is listed (`identity_contested`) and is never admitted as a new film. Then one step per 200 identified Films (two codes of one Film stay together). A step reads the stored facts, floors and viewings in bulk, asks the engine for the difference and commits facts, rating history, viewings, the row states, the counts and the watermark in **one** batch. The batch is refused unless the job is running under this instance and every row it read is unchanged, so a repeated step or a dead instance writes nothing twice. The writers are the set-based forms of the fact writer and the viewing writer and decide with the same comparator.

**Day entries.** A batch is also refused if the viewings of a Film and date changed after they were read, and a feed write is refused if the day entry of its Film and date changed after its read; each is then computed again, so a viewing is counted once. A day entry key that already stands under another Film (the code's claim moved between two imports) is not written a second time; the row is listed (`viewing_on_other_film`) and nothing stored is moved or deleted.

**Admission of films not in the catalog.** After the identified films, watched-only ones included, each remaining code is checked one per step: `boxd.it`, the film page, the TMDB document, then the unified admission (`admitRatedArchiveUnified`), with 3 seconds between films and under the shared Letterboxd cooldown (caller `letterboxd-identity:archive_import`). An admitted film is recorded in `letterboxd_film_code` and its facts are written by a following chunk step. Listed and not admitted: `identity_unproven` (the check refuses), `identity_ambiguous` (the movie already carries another code, or claims collide), `film_unavailable` (the page is gone, or the film kept failing, see below). The pause between films also holds across an instance hand-over. The TMDB document of the page's own link must exist and be that id and media type; its title and year are not compared with the page ([ADR 0277 Amendment 1](../../adr/0277-a-letterboxd-movie-page-without-a-year-admits-on-one-tmdb-movie-and-an-agreeing-title.md#amendment-1-2026-12-24-the-pages-tmdb-link-is-trusted)). A `movie` page with a numeric `data-tmdb-id` whose only TMDB link is its own TMDB button naming `tv/<id>` is that series, by the link's id ([ADR 0277 Amendment 2](../../adr/0277-a-letterboxd-movie-page-without-a-year-admits-on-one-tmdb-movie-and-an-agreeing-title.md#amendment-2-2026-12-26-the-tmdb-button-names-a-series)). The stored list reason is the coarse one, followed by `:` and the specific one where the check named it (`identity_unproven:no_tmdb_link`); the screen turns it into words and links the film by its `boxd.it` code. Rows of jobs run before this keep the coarse words. A refusal or conflict also logs `letterboxd_import` / `admit` with the film code, the specific reason and the TMDB id.

**Pause and resume.** A transport stop (cooldown, 403, challenge, 429, a refused or missing TMDB token, a closed or held admission) sets `paused` with a reason and a resume time: 15 minutes after a block, else 5, never before the cooldown ends. The tick resumes it; no attempt is counted. A Letterboxd or TMDB 5xx or timeout, or an unsettled admission, counts an attempt for that film and pauses. Films never tried go next, then the one whose last failure is oldest, so failing films do not hold the others back. A film is listed after three attempts once a source has answered about another film since its first failure, or once its first failure is one hour old; an outage shorter than that therefore lists nothing, and films listed during a longer one are tried again by sending the archive again.

**Budget and recovery.** An instance hands over to a successor after 600 D1 statements and requests. A synthetic archive of 2,200 identified films and 2,445 diary rows took 212 statements in one instance on local `workerd` with D1 (measured before admission was added). The two-minute tick starts a successor when a running job has not moved for two minutes and its instance is not alive. More than 60 such restarts with no completed step between them end the job `failed` (`restarts_exhausted`); the same archive can be sent again.

#### Films the archive no longer holds

[`src/letterboxd-archive-reconcile.js`](../../../src/letterboxd-archive-reconcile.js) (AIR-1224; [ADR 0292 amendment of 2026-12-28](../../adr/0292-letterboxd-archive-import-is-one-server-side-job.md#amendment-2026-12-28-a-film-absent-from-the-archive-loses-its-marks)). After the last film is dealt with and before the parsed rows are deleted, up to 100 Films per step lose their rating, watched mark and Diary viewings in one guarded batch. A step reads `personal_fact`, `personal_viewing` and `personal_floor` once each, and looks codes, claims, ids and name terms up by index; there is no statement per Film.

- **Held, so untouched:** a Film a job row was written to; a Film a claim or `letterboxd_film_code` names by an archive code; a Film with a viewing of an archive code.
- **Left with its marks and listed (`marks_kept`):** an entry that was not recognised led to its TMDB id or matches its name and year; or it has no trusted Letterboxd code and such an entry has a compatible year.
- **Left without a list:** anything learned or written at or after the export time.
- **Nothing removed (`marks_unchecked`):** no `watched.csv` film; an invalid or conflicting `watched.csv` row; an unreadable `diary.csv` row; more Films to clear, over the whole set before the first chunk, than the larger of 50 and 5% of marked Films (`too_many`); or a file-name user other than `LETTERBOXD_USERNAME` (`account`).

A cleared Film is a `marks_removed` item of the job's retained list; its `file` column holds the JSON of the previous rating, watched mark and viewing rows. The removed rating is also in `personal_rating_history`.

**End.** The parsed rows are deleted; the job summary, the unrecognised list and `letterboxd_film_code` stay. A failed job keeps the number of films it dealt with. An import cannot be undone ([ADR 0192](../../adr/0192-retire-view-index-selector-and-raw-object.md)).
