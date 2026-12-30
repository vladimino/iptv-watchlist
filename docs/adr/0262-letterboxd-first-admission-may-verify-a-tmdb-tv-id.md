# ADR 0262: A Letterboxd-first proof may admit a Film from one verified TMDB TV id; Discovery stays movie-only

**Status:** Accepted  
**Amended by ADR 0327:** [ADR 0327](0327-the-owner-corrects-a-film-from-tmdb-movie-to-tmdb-tv.md) (Accepted 2026-12-30; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2579#issuecomment-8221229841)): decision 4, only where the ADR 0057 path is the one way to retire a trusted movie id. The original text stays; not implemented.  
**Amended by ADR 0277 Amendment 1:** [ADR 0277](0277-a-letterboxd-movie-page-without-a-year-admits-on-one-tmdb-movie-and-an-agreeing-title.md#amendment-1-2026-12-24-the-pages-tmdb-link-is-trusted) (Accepted 2026-12-24; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2196#issuecomment-8045049561)): the title and year agreement of decision 2: the page's own TMDB link is trusted and title and year are not compared. The original text stays.  
**Amended by ADR 0277:** [ADR 0277](0277-a-letterboxd-movie-page-without-a-year-admits-on-one-tmdb-movie-and-an-agreeing-title.md) (Accepted 2026-12-22): the "exactly one page year" page rule for movie pages only; a TV proof still needs it. The original text stays.  
**Original decision date:** 2026-12-19 (Product Owner accepted ADR 0262 as written)  
**Recorded at:** 2026-12-19, from `main` `9a46ee60` (code and documents read at that head; public Letterboxd pages of the two named Watchlist lids re-read the same day; no production write, no forced sync, no S8c activation). Accepted the same day at PR HEAD `7ccd8e22`.  
**Approval source:** [Product Owner decision recorded by the Delivery Controller, ADR 0262 Accepted as written, 2026-12-19](https://github.com/vladimino/iptv-watchlist/pull/1713#issuecomment-7874435058). The owner replied «да, принимаю» at 21:46 Madrid to the question whether they accept ADR 0262 as written in [PR #1713](https://github.com/vladimino/iptv-watchlist/pull/1713). Acceptance authorizes implementation of the agreed scope and authorizes no production operation.  
**Related work:** [AIR-954](https://trello.com/c/SiHxLAFZ) (H0: listed Watchlist lids unresolved because Letterboxd-first admission is movie-only); [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md); [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md); [ADR 0217](0217-source-independent-film-admission.md); [ADR 0057](0057-tmdb-tv-identity-and-retired-movie-ids.md)  
**Supersedes:** None. It **amends** only the clauses listed in decision 6. The original texts of those Accepted records stay; the amendment takes effect through the later implementation delivery.  
**Superseded by:** None

## Context

The live Letterboxd-first admission proof admits a Film only when the page proves one TMDB **movie**. That rule is an omission relative to the owner's catalog, not a hard product limit: the catalog already holds typed `tmdb_tv` identities ([ADR 0057](0057-tmdb-tv-identity-and-retired-movie-ids.md)), and the owner decided on 19 December 2026 that films and some mini-series on the owner's radar may be catalog cards.

Confirmed facts at `main` `9a46ee60`:

1. **LID-first proof is movie-only.** [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) decision 2 and [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) decision 4 keep the accepted LID-first proof: redirect, complete page, no challenge, exactly one movie TMDB id agreeing with the TMDB document. Watchlist, Diary bridge and rated archive share that proof.
2. **TV is explicitly not admitted.** [ADR 0217](0217-source-independent-film-admission.md) decision 3, row `tmdb_tv`: the page names a TMDB TV id; not admitted; pending `tmdb_not_movie` until a separate TV decision. Live classifiers map `tmdb_tv` to `tmdb_not_movie` and admit only `tmdb_movie`.
3. **Discovery is movie-only and stays so.** ADR 0256 decision 1 and ADR 0241 refuse a `tmdb_tv*` key or a TV entry. This record does not change Discovery.
4. **The named radar titles cannot pass the movie proof.** Public pages re-read 19 December 2026: `dsfS` (`/film/the-night-manager/`) and `Rr4a` (`/film/the-day-of-the-jackal-2024/`) have empty `data-tmdb-id`, `data-tmdb-type="movie"`, no `themoviedb.org/movie/` link, and one visible TMDB TV link each (`tv/61859` and `tv/222766`). `parseFilm` takes a TMDB id only from a numeric `data-tmdb-id`. The Letterboxd TMDB link is not live admission identity ([ADR 0057](0057-tmdb-tv-identity-and-retired-movie-ids.md); `src/sources.js`). A TV path that trusted only numeric `data-tmdb-id` plus `data-tmdb-type="tv"` would still refuse these two titles.
5. **Producer fail-closed is unchanged.** While those listed lids have no Film, ADR 0241 decision 9 stops the whole Producer snapshot (`producer_identity_unresolved`). This record does not relax that rule and does not edit the Watchlist.

The owner does not want a catalog of every TV series in the world. The bound is the owner's Letterboxd-first radar sources, not a TMDB TV crawl.

## Decision

A Letterboxd-first source may admit one canonical Film when that source's own Letterboxd film page proves **exactly one TMDB TV work** and the TMDB TV document for that id agrees with the page. The verified identity is the TMDB TV id published by that page, stored as scheme `tmdb_tv`. Discovery remains movie-only. There is no world TV catalog, no lid-only admission, and no Watchlist edit.

Acceptance authorizes implementation of this agreed scope. It authorizes no production write, forced sync, live admission run or S8c activation. Production activation keeps its own gates. Live Letterboxd-first admission remains movie-only until that implementation is delivered.

### 1. Bound by Letterboxd-first source

The sources are the existing LID-first sources: Watchlist, Diary bridge and rated archive. They reuse one TV proof so one lid stays one Film. A later Watchlist, Diary or rated title whose page proves one TMDB TV work uses the same bound. That is the same decision, not a catalog of the world's series.

Out of scope, unchanged:

- Discovery: still a verified eligible TMDB **movie**; never a `tmdb_tv*` key or a TV entry; no TMDB TV search or browse.
- Seasons, episodes, and programme-only EPG titles that are not a Letterboxd-first radar source.
- Lid-only admission. ADR 0217 H1 stays dormant.
- Writing a TV number into the `tmdb` movie scheme.
- Treating a TMDB movie link, a title/year guess, a slug, or a Watchlist listing as TV proof.
- Editing or removing Watchlist items.
- Relaxing ADR 0241 decision 9 whole-snapshot fail-closed, or filtering unresolved listed ids.

One admitted TV work is one Film, not one Film per episode.

### 2. LID-first TV proof

The existing LID-first page rules stay: `boxd.it/<lid>` redirect, complete page, no challenge, slug / canonical / shortlink agreement, a non-empty title, and exactly one page year.

The page must publish **exactly one TMDB TV id**, and the TMDB **TV** document for that id must exist and agree with the page title and year, with the same discipline as the movie document check. A movie document is not a TV proof. A TV document is not a movie proof.

Page observation:

- If `data-tmdb-type` is `tv` and `data-tmdb-id` is one numeric id, that id is the TV id. When the page also shows a unique visible TMDB link, that link must be `tv/<same id>`.
- If `data-tmdb-id` is empty and the page shows **exactly one** visible `themoviedb.org/tv/<id>` anchor, that TV id is the page's published TV identity. `data-tmdb-type="movie"` with an empty id is not a movie identity. This is the live markup of `dsfS` (`tv/61859`) and `Rr4a` (`tv/222766`).
- Several TMDB links, a numeric movie id that still resolves as a movie, a movie link, or a link that disagrees with a numeric attribute: refuse or send to review. Do not silently convert a movie Film to TV.

The Letterboxd-first movie proof is otherwise unchanged: a page that proves one agreeing TMDB movie still admits as today.

### 3. Commit

The existing admission coordinator commits one fenced batch: one `film.id`, a trusted `tmdb_tv` claim, a trusted `letterboxd` claim, `canonical_identity` `tmdb_tv:<id>`, the page-check evidence, and the receipts. Reuse the existing owner of that trusted `tmdb_tv` or lid. A second owner, a different trusted value, or a ledger veto is the existing `conflict` with nothing written.

`tmdb` movie numbers and `tmdb_tv` numbers are never compared ([ADR 0057](0057-tmdb-tv-identity-and-retired-movie-ids.md)). The TV reservation key is distinct from `admission:tmdb:<n>` so equal numbers in the two namespaces cannot share a reservation. Exact mint spelling and digest encoding are implementation of this contract, not a new product choice. No schema change is required: the unique index on trusted `(scheme, value)` already separates the namespaces, and `canonical_identity` already allows `tmdb_tv:<id>`.

### 4. ADR 0057 retirement stays owner-confirmed

Live LID-first admission may derive a trusted `tmdb_tv` claim from the page proof in decision 2, without a per-title owner confirmation. That answers ADR 0057's open question only for this Letterboxd-first admission path.

Retirement of an **already trusted** movie id remains the ADR 0057 owner-confirmed path. A link-versus-attribute disagreement with a numeric movie id present stays review. ADR 0057's rule that a TV number is never stored as a movie id is unchanged.

### 5. What is not decided here

No runtime code, schema, migration, flag, Scheduled Task, backfill, import, cutover, forced Letterboxd or Producer run, Watchlist edit, Producer snapshot-policy change, or S8c activation. No Discovery TV ingest. No lid-only branch. No mini-series classifier and no hardcoded two-lid allowlist. Enrichment, prediction and search of an admitted TV Film follow the existing "every admitted Film enters all applicable lifecycle processes" rule after implementation; this record does not invent a second lifecycle.

### 6. Clauses amended by this Accepted record

This record amends only:

1. **ADR 0256 decision 2.** LID-first proof may be one verified TMDB TV id as well as one movie id. Decision 1 Discovery movie-only / never `tmdb_tv*` stays.
2. **ADR 0241 decision 4 LID-first** and the Watchlist / Diary / rated source-table proof. Decision 9 whole-snapshot fail-closed stays. Discovery TV refusal stays.
3. **ADR 0217 decision 3 row `tmdb_tv`.** Replace "not admitted; pending `tmdb_not_movie` until a separate TV decision" with this bounded LID-first TV admission. Lid-only H1 stays dormant.
4. **ADR 0057 decision 2 and the open question** whether `tmdb_tv` is ever derived without an owner confirmation, for this Letterboxd-first admission path only. Movie-id retirement stays owner-confirmed.
5. **AGENTS.md Canonical Film.** A verified eligible TMDB movie, or a Letterboxd-first verified TMDB TV id, may admit a Film. A Letterboxd id is still added when a Letterboxd-first proof supplies it.

The ADR registry and the `Amended by` notes on those records are updated in this documentation delivery. Current-runtime descriptions stay accurate until the implementation is delivered.

## Alternatives considered

These alternatives were the H0 product dispositions and the bounded-scope screen. They are recorded so the accepted design can be reviewed. The owner accepted this record as written.

- **Keep movie-only admission and wait for a movie id, or edit the Watchlist.** Rejected by the owner on 19 December 2026: the named titles must become catalog cards, and the Watchlist is not edited to fit the current proof.
- **Lid-only admission.** Rejected for this problem: the pages publish a TMDB TV identity; ADR 0217 H1 stays dormant.
- **Relax ADR 0241 decision 9 so unresolved listed lids do not stop the Producer snapshot.** Rejected: fail-closed stays; the titles are admitted instead of filtered.
- **Admit Discovery TV or crawl TMDB TV.** Rejected: the owner does not want a world TV catalog. Discovery stays movie-only.
- **Hardcode only `dsfS` and `Rr4a`, or classify mini-series versus series.** Rejected as extra product machinery. The bound is Letterboxd-first radar proof of one TMDB TV work.
- **Trust only numeric `data-tmdb-id` with `data-tmdb-type="tv"`.** Rejected as insufficient: the named pages currently publish the TV id only on the unique TMDB TV link.

## Consequences

- After Acceptance and implementation, a Letterboxd-first radar title whose page proves one TMDB TV work can become a catalog card, including `dsfS` and `Rr4a`.
- Discovery, lid-only admission, Watchlist membership, and Producer fail-closed stay as they are.
- Readers that still assume every admitted Film has a movie `tmdb` claim must learn `tmdb_tv` in the implementation delivery. That is existing ADR 0057 work, not a new identity scheme.
- Until implementation is delivered, live admission remains movie-only.

## Recovery and migration boundary

This record writes no data and changes no runtime. Implementation is a later delivery. A code revert would not undo Films admitted after a later live delivery. No flag, migration or production operation is authorized here.

## Evidence

- **Product direction:** owner decision 19 December 2026, recorded on [AIR-954](https://trello.com/c/SiHxLAFZ).
- **ADR Accept:** [Delivery Controller comment, 2026-12-19](https://github.com/vladimino/iptv-watchlist/pull/1713#issuecomment-7874435058), recording the owner's «да, принимаю».
- **H0 diagnosis:** listed lids `dsfS` and `Rr4a` pending, no Film, movie-only LID-first proof; Producer `producer_identity_unresolved`.
- **Page observation:** 19 December 2026 public Letterboxd reads named in Context.
- **Implementation:** not started. This PR is documentation only.
- **Dated verification:** not recorded. No production admission of these lids is claimed.
- **Uncertainty:** HTML of 13 December 2026 was not archived; the current pages are the observation used for the proof rule.

## Follow-ups

- Implementation of the LID-first TV proof and readers, then natural admission of the listed radar titles. S8c switch remains a separate gate on AIR-954.
