# AIR-934 dense shortlist, 15 Dec 2026

Offline. `dense --confirm-go` is not authorized. No production snapshot of `film_search_term` is in this checkout, and none was exported for this note.

The `n`–`z` scan used 16 sends and found no gram whose bounded count was 501. Another lexicographic slice would repeat that miss. The selector instead counts seven explicit trigrams (`the`, `ing`, `ова`, `ени`, `ция`, `pro`, `ion`), three indexed statements each, 21 sends at most. It keeps the first trigram whose gram count stops at 501 and whose exact-name count and prefix count are both 0. A zero prefix count is what puts the gram phase on the first page: any name equal to the trigram, or any name inside `term` to `term + U+10FFFF`, makes the reader serve exact or prefix first.

`node tests/film-search-serving-harness.mjs` builds those rows with `buildFilmSearchRows`. `the` is rejected because the alias `the picture N` is a prefix. `ing`, taken from `zz listing N`, is kept, and the first search page is a nonempty gram witness. The receipt stores the shortlist length, the counts and the reason. It does not store the trigram. `dense` without `--confirm-go` sends nothing.

The earlier negative name-competitor probe cost 17 764 provider rows because that harness statement walks the term primary key for one Film. The product reader already reads a Film's names through `film_search_term_by_film`. This note adds no index and does not change the reader, the caps or the six retained classes. A live run needs its own GO.
