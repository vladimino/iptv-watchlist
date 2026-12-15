# AIR-934 dense shortlist, 15 Dec 2026

Offline. `dense --confirm-go` is not authorized. No production snapshot of `film_search_term` is in this checkout, and none was exported for this note.

The `n`–`z` scan used 16 sends and found no gram whose bounded count was 501. Another lexicographic slice would repeat that miss. The selector instead counts seven explicit trigrams (`the`, `ing`, `ова`, `ени`, `ция`, `pro`, `ion`), three indexed statements each, 21 sends at most. It keeps the first trigram whose gram count stops at 501 and whose exact-name count plus prefix count is at most 24. That leaves one place on the 25-item page, inside W=200, for the gram phase. The first page must still show the gram witness. Twenty-five or more competing names fill the page before that phase, so the trigram is not kept.

`node tests/film-search-serving-harness.mjs` builds those rows with `buildFilmSearchRows`. `the` is rejected because hundreds of aliases start with it. `ion` with 25 prefix names and a dense gram is rejected. `ing`, taken from `zz listing N` with 10 extra prefix names, is kept, and the first search page is a nonempty gram witness. The receipt stores the shortlist length, the counts and the reason. It does not store the trigram. `dense` without `--confirm-go` sends nothing.

A later live run has to record, before the command, the schema version, the film-search authority and serving pins, the work-bound contract, and a clear natural window. The completion receipt did not record those live pins. Git can show which search files and migrations differ from `78fcd6d4`. That is not a live pin. A missing fact stays missing. A dense witness would not by itself accept all eight classes. If the retained facts do not prove equivalence, that decision stays with the Controller and the owner.

The earlier negative name-competitor probe cost 17 764 provider rows because that harness statement walks the term primary key for one Film. The product reader already reads a Film's names through `film_search_term_by_film`. This note adds no index and does not change the reader, the caps or the six retained classes. A live run needs its own GO.
