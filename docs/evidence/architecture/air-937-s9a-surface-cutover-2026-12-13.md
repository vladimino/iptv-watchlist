# AIR-937 S9a: programme, Watchlist and Finds title cutover — offline package, 2026-12-13

Scope: [ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md) sections 2, 9 and 10, the consumer switch after the dark reader
([AIR-937](https://trello.com/c/s2M2l1FG)). The dark reader is the [earlier note](air-937-s9a-surface-titles-2026-12-13.md). This note is the
offline wiring. Merging it is the live switch. No production read or write was run for this package.

## What the routes do

At an open Film/Person marker, `GET /api/programme`, `GET /api/watchlist` and `GET /api/catalog/available` call `applySurfaceTitles`.
It paints `titleState` onto the film objects those routes already return. The local stand-in still uses `localizedTitleStore`. Finds
keeps the catalog record title when the marker is not servable, so a Finds page without the domain does not become a 503.
`findsTitleKey` still sees the record title, before the paint. Person names still come from the reviewed dictionary and the owner-review
overlay. Shows, plot and eligibility are not painted. No `/film/` permalink is added. Events keep their stored text when there is no
resolved canonical string. `catalogTitlesFromD1` remains the provisional source for admin dictionaries, ratings labels and enrichment.

The page states, agreed with the AIR-938 and AIR-939 review holds so a conflict is not an empty link:

- `resolved`: `title` is the canonical value.
- `title_conflict`: `title` is null, candidates are kept, the link text is «Название не согласовано».
- `title_missing`: `title` is null, `titleLabel` is `original`, the link text is the original with «оригинальное название».
- `unavailable`: `title` is null, `titleReason` is the reader code, the link text is «Название недоступно».
- `unproven`: the stored document title stays.

Sort and search use the original for conflict, missing and unavailable. They do not sort on the status phrase.

## Read accounting

`tests/catalog-surface-titles.mjs` counts D1 statements for distinct proven Films through the real `displayTitles`. A page of 24 Films
costs the same number of statements as one Film. 80 costs the same as one. 81 adds one chunk. The statements are SELECTs. The same test
paints a programme member, a conflict, a missing title, an unavailable read and an unproven slot, and checks that shows, people, plot
and the original are left in place.

Rollback of this package is reverting the commit. There is no flag.
