# AIR-937 S9a: programme, Watchlist and Finds title cutover — offline package, 2026-12-13

Scope: [ADR 0243](../../adr/0243-canonical-film-search-and-read-contract.md) sections 2, 9 and 10, the consumer switch after the dark reader
([AIR-937](https://trello.com/c/s2M2l1FG)). The dark reader is the [earlier note](air-937-s9a-surface-titles-2026-12-13.md). This note is the
offline wiring. Merging it is the live switch. No production read or write was run for this package.

## What the routes do

At an open Film/Person marker, `GET /api/programme`, `GET /api/watchlist` and `GET /api/catalog/available` call `applySurfaceTitles`.
It paints `titleState` onto the film objects those routes already return. The local stand-in still uses `localizedTitleStore`. Finds
keeps the catalog record title only on the explicit legacy stand-in (and when the reader is not loaded). A held or unreadable marker is the typed 503, not the catalog title. The prediction, metadata and Watchlist fences close again after the title read. The last title-marker observation is mapped to the typed 503; it does not escape as an untyped 502.
`findsTitleKey` still sees the record title, before the paint. Person names still come from the reviewed dictionary and the owner-review
overlay. Shows, plot and eligibility are not painted. No `/film/` permalink is added. Events keep their stored text when there is no
resolved canonical string. `catalogTitlesFromD1` remains the provisional source for admin dictionaries, ratings labels and enrichment.

The page states, agreed with the AIR-938 and AIR-939 review holds so a conflict is not an empty link:

- `resolved`: `title` is the canonical value.
- `title_conflict`: `title` is null, candidates are kept, the link text is «Название не согласовано».
- `title_missing`: `title` is null, `titleLabel` is `original`, the link text is the original with «оригинальное название».
- `unavailable`: `title` is null, `titleReason` is the reader code, the link text is «Название недоступно».
- `unproven`: the stored document title stays.

A document title that the paint replaces or clears stays in `aliases`. Programme search and Finds search both match that name. Sort and search use the original for conflict, missing and unavailable. They do not sort on the status phrase. A failed display-title read marks the film `unavailable` and leaves the page on D1. It does not open the EPG compatibility mirror and it does not guess the document title.

## Read accounting

`tests/catalog-surface-titles.mjs` counts D1 statements for distinct proven Films through the real `displayTitles`. A page of 24 Films
costs the same number of statements as one Film (30). 80 costs the same as one (30). 81 adds one chunk (48). The statements are SELECTs.
The same test paints a programme member, a conflict, a missing title, an unavailable read and an unproven slot, and checks that shows,
people, plot and the original are left in place. `tests/watchlist-routes.mjs` counts the whole `GET /api/programme` for a resolved cohort:
173 statements with 10 resolved members and 3 placeholders, 227 with 300 resolved members and 3 placeholders. The extra 290 members add
54 statements, bounded per chunk of 80, not one query per member.

Rollback of this package is reverting the commit. There is no flag.
