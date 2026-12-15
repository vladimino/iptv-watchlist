# AIR-934: what the STOP receipt measures, and the next envelope

15 Dec 2026. Offline. No production SELECT. The live invocation stays the one on HEAD `19b0d139`.

## Measured

The retained receipt's control bucket is 13 statements and 5020 provider rows on each completed page. The receipt does not split those 5020 rows by statement, so the note does not name one SQL string as the source of that charge.

One offline page for `q=abyss` on the schema fixture issues at least two `sqlite_master` reads and at least two statements that name `film_person_authority`. The fixture's `meta.rows_read` is the result length, not D1 rows visited, so it does not reproduce 5020.

The current sample `LIMIT 8` reads postings. On the fixture the gram range `a`–`b` returns the dense term `abb` more than once, so a later rare term in the same eight rows can be hidden. That is a fixture result, not a new production sample.

## Inferred, not measured

A repeated `sqlite_master` inventory is the plausible source of a multi-thousand provider-row charge, because the marker statement returns one row. The retained receipt cannot confirm that split.

## Applied offline, not a new production read

The closing fence of `searchFilms` and of the canonical read model uses `readServedMarker` after an opening `readAuthority` has proved the served marker. The marker, fence and baseline are read again, and the generation is compared. `displayTitles` reuses that opening gate inside the same search. There is no cross-request cache. Exact version reads stay on `readAuthority`.

Samples seek the next distinct term, at most eight per kind inside `a`–`b`: 16 statements per kind (eight seeks and eight counts) and 48 across name, gram and token. Each seek returns one row. Each count stops at 501. The receipt lists attempted and answered calls and provider rows by statement shape. A known meta on a refused call stays in that total; a missing meta is an unknown attempt, not a zero. A short-token class may use a third page only when the second carried `next` and the token phase has not been seen. Search semantics and the caps are unchanged. Another production read is not authorized.

On the same fixture page, before this close path, one `q=abyss` search issued 5 `sqlite_master` reads and 8 statements naming `film_person_authority`. Those counts are statement counts. The fixture `rows_read` is the result length, not a D1 bill. After the change that page issues 1 search-schema inventory, 1 person-table inventory and 1 schema-version read. The closing comparisons are fresh marker rows. The earlier 5 `sqlite_master` reads were the same fixture before this close path.
