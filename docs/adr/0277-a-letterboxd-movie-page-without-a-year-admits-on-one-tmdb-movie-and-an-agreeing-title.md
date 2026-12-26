# ADR 0277: A Letterboxd movie page without a year admits on one TMDB movie id and an agreeing title

**Status:** Accepted  
**Amendment 1 (2026-12-24):** the page's own TMDB link is trusted: title and year are no longer compared with the TMDB document; see [Amendment 1](#amendment-1-2026-12-24-the-pages-tmdb-link-is-trusted).  
**Amendment 2 (2026-12-26):** a `movie` page whose own TMDB button names a series is that series; see [Amendment 2](#amendment-2-2026-12-26-the-tmdb-button-names-a-series).  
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

## Amendment 1 (2026-12-24): the page's TMDB link is trusted

**Status:** Accepted  
**Approval source:** [Product Owner decision recorded by the Delivery Controller, 2026-12-24](https://github.com/vladimino/iptv-watchlist/pull/2196#issuecomment-8045049561): «Доверять ссылке».  
**Related work:** [AIR-1107](https://trello.com/c/gWwqPwgn)

**Context.** The first real archive import refused 15 films as `identity_unproven`. Some are already in the catalog and differed from TMDB only by a subtitle or spelling, or by a festival-premiere year.

**Decision.** In every Letterboxd admission path whose anchor is the film page's own TMDB id or link (archive import and rated-archive adapter, rated-archive identity step, Diary bridge, Watchlist, owner lid re-check and attach), for movies and for TV, the TMDB document must exist and be that id and media type. The page title and year are **not** compared with the document's title or first release or air year.

This replaces the title and year agreement in decision 2 and the last sentence of decision 5 of this record, the same requirement in [ADR 0217](0217-source-independent-film-admission.md) decision 3, [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) decision 4 (LID-first), [ADR 0262](0262-letterboxd-first-admission-may-verify-a-tmdb-tv-id.md) decision 2, and the "TMDB detail agreement" that [ADR 0087](0087-rated-archive-film-admission.md), [ADR 0090](0090-rated-identity-redirect-proof-and-retry.md), [ADR 0166](0166-diary-rated-only-identity-bridge.md) and [ADR 0292](0292-letterboxd-archive-import-is-one-server-side-job.md) reuse.

**Unchanged.** One TMDB id or link per page; a complete page; code, slug and canonical-path ties; a non-empty page title; at most one page year, and exactly one for TV; contested, ambiguous, retired and historical-alias guards; comparison of an export row with its page; and the rule that a title and year alone accept no identity.

**Consequences.** A wrong link on Letterboxd is repeated here; the owner accepted this. A newly minted Film's initial original title is the page name, which may differ from TMDB's spelling. No rule-version or digest change and no migration: hashed inputs are the same. `detail_title_mismatch` and `detail_year_mismatch` are no longer produced by these paths; stored ones keep their classes. The archive import logs the specific refusal reason; the stored list reason is unchanged.

## Amendment 2 (2026-12-26): the TMDB button names a series

**Status:** Accepted  
**Approval source:** [Product Owner decision recorded by the Delivery Controller, 2026-12-26](https://github.com/vladimino/iptv-watchlist/pull/2333#issuecomment-8081180704): «создавать как сериалы, потому что это они и были».  
**Related work:** [AIR-1183](https://trello.com/c/kTDpc9Aq); [evidence](../evidence/film-person/air-1183-movie-pages-linking-tv-2026-12-26.md)

**Context.** Some series are published by Letterboxd as `data-tmdb-type="movie"` with a numeric `data-tmdb-id`, while the page's TMDB button links `tv/<id>`. They were refused as unreadable.

**Decision.** A page of type `movie` with one numeric `data-tmdb-id`, whose only visible TMDB link is its TMDB button (`data-track-action="TMDB"`) naming exactly `tv/<id>` (an optional trailing slash; a season or episode address does not count), is that TV series. The TV id is taken from the link; the `data-tmdb-id` is not used. This is one page-reading rule, so it holds in every path that reads the page through `pageTmdbObservation` (archive import and rated archive, Watchlist, Diary bridge, owner check; lid-only and lid attach see a TV page and attach nothing).

**Unchanged.** A link that is not the button, a second TMDB link, or a movie link naming another id stay refused. A TV proof needs exactly one page year and an existing TV document with that id (ADR 0262). Discovery stays movie-only. No migration, rule-version or digest change.

**Not covered.** `verifyPage` of the older Diary check and lid re-check, and the export identity resolver, still read `data-tmdb-id`.
