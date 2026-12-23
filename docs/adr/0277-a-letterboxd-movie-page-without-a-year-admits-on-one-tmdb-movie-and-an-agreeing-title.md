# ADR 0277: A Letterboxd movie page without a year admits on one TMDB movie id and an agreeing title

**Status:** Accepted  
**Original decision date:** 2026-12-22 (Product Owner)  
**Recorded at:** 2026-12-22  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/1957#issuecomment-7973861070  
**Selected option:** admit a film without a year on the single TMDB movie link with a matching title, in all Letterboxd admission paths  
**Related work:** [AIR-815](https://trello.com/c/tUbTyFQe); [ADR 0217](0217-source-independent-film-admission.md); [ADR 0262](0262-letterboxd-first-admission-may-verify-a-tmdb-tv-id.md)  
**Supersedes:** None. It **amends** the one-year page rule of ADR 0217 decision 3 ("the existing movie path keeps its one-year requirement unchanged") and of the LID-first page rules of ADR 0262 ("exactly one page year"), for movie pages only.  
**Superseded by:** None

## Context

A film that is not yet released (for example a sequel not in production) is normal on a Watchlist. Its Letterboxd page shows no year and TMDB holds an empty `release_date`. The Watchlist add `Ebcw` ("Death Stranding": `data-tmdb-type="movie"`, `data-tmdb-id="1061741"`, TMDB status Planned) was refused `page_year_missing` and could never be admitted.

The owner was asked, in Russian, whether to amend ADR 0217 and ADR 0262 so that a film without a year is admitted on the single TMDB movie link with a matching title in all Letterboxd admission paths, and answered "одобряю".

## Decision

1. In every Letterboxd admission path (Watchlist, Diary, ratings: the Diary bridge, the rated-archive step, the export identity resolver, and the owner lid re-check that composes the same check), a **movie** page with **no** page year is admissible.
2. The other proof rules do not change: complete page, exactly one TMDB id of type `movie`, a non-empty page title, the code, slug and canonical-path ties, and an existing TMDB movie document with that id whose `title` or `original_title` agrees with the page title.
3. Two different page years are still refused (`page_year_inconsistent`).
4. The year stays **unknown**: the admission writes `NULL` (proof root and legacy page digest hash `null`). Nothing copies a TMDB release year at admission. A page without a year whose TMDB document already has a `release_date` is admitted the same way; the release year is not compared, and the canonical year is filled by ordinary enrichment from its authority.
5. An export row that carries a year for a page that shows none is not a disagreement (there is nothing to compare). The rated-import step's existing TMDB comparison may still use the export year against a published release year.
6. **TV is not covered.** The approved wording names the TMDB movie link. A Letterboxd-first TV proof (ADR 0262) still needs exactly one page year (`page_year_missing`). Widening it needs a separate owner decision.

## Versions, digests and pending work

No rule-version constant changes (`ATTACH_PROOF_VERSION`, `WATCHLIST_RULE_VERSION`, `DIARY_RULE_VERSION`). For every page with a year the hashed inputs are byte-identical, so stored proof digests, evidence keys and receipts stay stable; `year: null` is a new input that collides with none of them. Changing a version would instead re-root already admitted films and make a re-check look like independent corroboration.

An already pending item needs no version and no manual write: `page_year_missing` carries an ordinary retry time, and the next due check runs the new rule.

No migration: every admission year column is nullable.

## Alternatives considered

- Keeping the refusal and waiting for a published year. Rejected by the owner: such films are normal on a Watchlist.
- Taking the year from TMDB at admission. Not proposed: the approved wording keeps the year unknown until published.

## Consequences

For a movie page without a year the proof rests on the page's own TMDB id and the title agreement; the release-year tolerance no longer contributes. In the export identity resolver two year-less rows with one title still stop as `same_title_year`.

## Recovery and migration boundary

A code rollback restores the refusal for later checks and leaves admitted Films in place. This record authorizes no production operation.

## Evidence

- **Offline verification:** [AIR-815 year-less admission](../evidence/film-person/air-815-yearless-admission-2026-12-22.md)
- **Production:** not verified at the time of recording.
