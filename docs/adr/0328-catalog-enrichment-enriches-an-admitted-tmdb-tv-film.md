# ADR 0328: Catalog Enrichment enriches a Film admitted as TMDB TV from its typed TV id

**Status:** Accepted  
**Original decision date:** 2026-12-30 (Europe/Madrid). Selected options: **credits A** (Letterboxd stays the only credit source) and the existing TV Films are enriched by the running producer itself  
**Recorded at:** 2026-12-30  
**Approval source:** [Product Owner decision recorded on the card](https://trello.com/c/6AaszetE#comment-6b34f3d1e43d10a9a6f27eb5)  
**Related work:** [AIR-1299](https://trello.com/c/6AaszetE)  
**Supersedes:** None. Amends [ADR 0283](0283-a-tmdb-tv-film-links-letterboxd-and-tmdb-persons.md) ("link only": TMDB TV becomes a source of fields and titles) and [ADR 0211](0211-catalog-enrichment-producer.md) decision 2 (the TMDB and Wikidata sources also hold a TV anchor)  
**Superseded by:** None

## Context

A Film admitted from one verified TMDB TV id ([ADR 0262](0262-letterboxd-first-admission-may-verify-a-tmdb-tv-id.md)) has no `tmdb` anchor, so the producer asks only its Letterboxd page: no TMDB or Wikidata state rows, no Russian title or synopsis. The Russian recheck cannot help, because it reopens only TMDB and Wikidata rows.

Read-only production query of 2026-12-30: 14 such Films (of 16479). All have a Letterboxd anchor, a `film` state row and Letterboxd-attributed core values; 6 are on the Watchlist; none has a localization source value or an owner metadata lock; 13 hold Letterboxd credits (4 of them hold TMDB credits too); 1 TV number also exists as a trusted movie id. Provenance mode is `enforce`.

## Decision

### 1. One TV anchor under the existing TMDB source

The anchor is the rule of ADR 0283: the Film's only trusted TMDB claim of either kind is one `tmdb_tv` id, not conflicting and held by no other Film. The `tmdb` and `wikidata` sources then apply, with the same parts, rows, queue, priority, backoff, receipts, fences and Russian recheck as a movie.

Wherever the producer stores or compares the anchor value (state rows, anchor digest, provenance, localization and title proof) it is the token `tv:<id>`; a movie stays bare digits. Endpoint and Wikidata property are chosen from the token. The commit guard reads a `tv:<id>` anchor as the `tmdb_tv` claim. A movie and a series with the same number can therefore never share a request, a row or a proof. The anchor digest of a movie Film does not change.

### 2. Sources and fields

One request `tv/<id>` (`ru-RU`, with translations, images, alternative titles and aggregate credits), and one Wikidata query by **P4983** (TMDB TV series id), never P4947.

| Fact | TMDB TV source |
| --- | --- |
| year | `first_air_date` |
| synopsis, poster | same Russian-first selection as a movie |
| genres | reviewed TV id mapping; compound ids map to both labels, an unmapped id is a gap |
| url | `themoviedb.org/tv/<id>` |
| runtime | **not supplied**: an episode runtime is not a Film runtime. The Letterboxd value stays |
| Russian title | translations `data.name`; Wikidata label as fallback |
| other Russian titles | `alternative_titles.results`, aliases only |
| original title | `original_name`, identity-checked, with proof anchor `tv:<id>` |
| countries | `production_countries`, stored under the token; the movie background fill never asks it |
| release facts | unchanged (ADR 0321 already reads TV) |
| ratings | none: this producer stores no TMDB rating |

Precedence, language upgrade, fill-only and owner protection are those of movies. Movie-only paths (dead-id successor of ADR 0305, Discovery observation) do not take a TV token.

### 3. Credits

Letterboxd stays the only credit source of a TV Film. TMDB aggregate credits remain name-link evidence exactly as in ADR 0283: no TMDB credit and no TV character is written, and nothing is removed under [ADR 0323](0323-tmdb-film-credits-follow-the-source.md).

### 4. Letterboxd agreement

A TV anchor is agreed only when the page proves the same TV id by the page rule of ADR 0262 decision 2. A movie id or another TV id on the page is the existing identity disagreement, except a movie id retired from this same Film (ADR 0057, or `tmdb_dead` under ADR 0327): that is history, not a disagreement.

### 5. Settled TV Films enter by computation

In its idle lane the drainer selects a bounded batch of Films that hold the TV anchor and no `tmdb` core row for it, and sets the existing `check_anchors` marker on the `film` row. The ordinary step then creates the rows. The selection is indexed, stores nothing new and is empty once every such Film is planned; it also covers Films admitted later. The changed anchor digest re-confirms the Letterboxd core under `enforce`. No new queue, cron, Task, flag or per-Film run.

## Alternatives considered

- **Keep TV without enrichment.** Rejected: the owner asked for it on AIR-1299.
- **A new source `tmdb_tv`.** Rejected: the closed source and anchor-scheme checks of the state and provenance tables would need table rebuilds, and every TMDB reader a second source.
- **Credits B: TMDB primary, as for movies.** The whole aggregate list, including single-episode guests of every season: hundreds of Persons for a long series, each then enriched. Season 0 is incomplete.
- **Credits C: only the `tv/<id>/credits` main cast.** Russian-source credits of a small size, but a second list shape; ADR 0283 rejected it as link evidence.

## Consequences

- Russian titles, synopses and posters appear where the sources have them; a Russian TMDB synopsis or poster replaces the English Letterboxd one by the ordinary language rule.
- A TV Film with no Letterboxd anchor would have no credits (none exists today).
- Wikidata may hold no series under P4983: an ordinary typed gap, asked again by the recheck.

## Recovery and migration boundary

No D1 migration. Reverting the code stops TV requests: the older anchor set has no TV anchor, so the TV rows become `not_applicable` and `tv:<id>` is never sent to a movie endpoint. Written values and provenance stay. `catalog_enrichment` pause stops the producer as a whole.

Acceptance authorizes implementation and, with its ordinary deployment, the natural enrichment of the TV Films by the running producer. It authorizes no manual run, flag or data repair.

## Evidence

- **Original decision:** [card comment](https://trello.com/c/6AaszetE#comment-6b34f3d1e43d10a9a6f27eb5).
- **Number and the §4 retired-id exception:** [card comment](https://trello.com/c/6AaszetE#comment-6b3507980590c90d80544592), 2026-12-30 (drafted as 0327, which ADR 0327 of AIR-620 took first).
- **Implementation:** AIR-1299. Code: [`catalog-enrichment-plan.js`](../../src/catalog-enrichment-plan.js), [`catalog-enrichment-sources.js`](../../src/catalog-enrichment-sources.js), [`catalog-enrichment-producer.js`](../../src/catalog-enrichment-producer.js).
- **Dated verification:** the counts in Context, 2026-12-30.
- **Uncertainty:** TMDB TV response shapes need recorded fixtures; Wikidata P4983 coverage of the 14 Films is not measured.

## Follow-ups

TV characters and episode runtime, if wanted, are separate decisions.
