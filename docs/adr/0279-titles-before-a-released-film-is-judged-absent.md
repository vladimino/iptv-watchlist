# ADR 0279: A new Watchlist Film's titles are fetched before its showings are judged absent

**Status:** Accepted
**Original decision date:** 2026-12-23
**Recorded at:** 2026-12-23
**Approval source:** [Product Owner decision](https://github.com/vladimino/iptv-watchlist/pull/1977#issuecomment-7987882575): new additions get their titles from TMDB and Wikidata at once; a released Film with no match in the programme shows "no showings" at once and is refined by later publications; a temporary false "no" is accepted.
**Related work:** [AIR-697](https://trello.com/c/hgcBWBXg)
**Supersedes:** None. It amends decision 6 of [ADR 0232](0232-watchlist-admission-wakes-discovery.md) for released Films and the addressed unit set of [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) decision 6.
**Superseded by:** None

## Context

A new Film's `localization` rows waited in the ordinary FIFO backlog, so for hours the lookup had no Russian title to search with. The lookup also never proved absence, so a released Film without a candidate stayed `pending` for ever. Unreleased Films are covered by [ADR 0278](0278-an-unreleased-film-is-proven-absent-at-once.md).

## Decision

1. **Addressed titles.** An addressed pick runs `core` and `localization`. A Film of an unsettled occurrence whose TMDB or Wikidata title was never fetched is addressed too, behind every Film that still waits for its first core. The Person lane defers for a first core only, as before. Retry times, held rows, redirects and identity disagreements are respected.
2. **Proven absence of a released Film.** A complete lookup proves absence when the Film has no trusted TMDB claim, or both its `tmdb` and `wikidata` localization rows are terminal or already carry a fetched source version. A positive showing wins.
3. **It stays unknown** when the identity is unresolved or moved, core is not usable, the lookup is incomplete or failed, a title fetch is not finished (a failure or an upstream cooldown included, and an ambiguous translation), a held row is not proven by the binder, a verified observation of the Film could not be assigned, or an undecided observation matches one of the Film's titles within the resolver's year window. An observation decided as not a movie (`excluded_nonfilm`, a TV identity) is not open.
4. **Other distribution titles.** TMDB `alternative_titles` of RU, BY, KZ and KG releases (the same request) and Russian Wikidata aliases are stored as `film_alias` rows of kind `alternative_ru` (at most 20 per source) through the fenced Film writer, before the localization row turns terminal. They are search inputs only; the display title is unchanged. A localization row that was already terminal is not refetched for them.
5. A later publication shows its showings through the read-time join; the settled receipt is not read.

## Alternatives considered

Keeping a released Film `unknown` until its identity is matched in the programme was rejected by the owner (no exit). Fetching titles in the ordinary backlog order was rejected: it misses the ten-minute ceiling.

## Consequences

Per addressed Film: one Wikidata request and the Wikidata title write on top of the core step (the TMDB translations and alternative titles arrive with the core request). The offline drain step went from 212 to 307 statements and from 1 to 2 upstream requests. Settlement adds one indexed read per released Film. No migration, new table, index or flag.

Known limits. The EPG publication's known-film scan reads the Watchlist metadata cache, not these titles; a new Film's showings reach the programme through Discovery resolution. An `absent` receipt is terminal and is not reopened.

## Recovery and migration boundary

Code rollback restores core-only addressed picks and stops new `absent` settlements of released Films. Written titles and settled receipts remain. Pending receipts settle through the ordinary retry; this record authorizes no manual write or run.
