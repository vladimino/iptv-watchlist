# AIR-934: what the STOP receipt measures, and the next envelope

15 Dec 2026. Offline. No production SELECT. The live invocation stays the one on HEAD `19b0d139`.

## Measured

The retained receipt's control bucket is 13 statements and 5020 provider rows on each completed page. The receipt does not split those 5020 rows by statement, so the note does not name one SQL string as the source of that charge.

One offline page for `q=abyss` on the schema fixture issues at least two `sqlite_master` reads and at least two statements that name `film_person_authority`. The fixture's `meta.rows_read` is the result length, not D1 rows visited, so it does not reproduce 5020.

The current sample `LIMIT 8` reads postings. On the fixture the gram range `a`–`b` returns the dense term `abb` more than once, so a later rare term in the same eight rows can be hidden. That is a fixture result, not a new production sample.

## Inferred, not measured

A repeated `sqlite_master` inventory is the plausible source of a multi-thousand provider-row charge, because the marker statement returns one row. The retained receipt cannot confirm that split.

## Envelope, not applied

Closing a request with `readServedMarker` keeps a fresh marker, fence and baseline and skips a second schema inventory. The opening `readAuthority` stays. Nothing is cached across requests. Sample the next distinct term with a keyset seek, still eight terms inside `a`–`b`, without an unbounded `DISTINCT` scan. A short-token class whose first page is filled by exact and prefix phases stays incomplete until a later page shows the token phase; the phase is not forced. Caps, the range and the class digest stay. Another production read needs a separate acceptance of this envelope.
