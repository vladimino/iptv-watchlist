# Stored Person names: migration 0126, backfill and comparison (AIR-1319)

[ADR 0334](../adr/0334-the-derived-person-name-is-stored-and-read-by-bulk-name-readers.md). Procedure, **not a GO**. Every step below that touches production needs its own owner operation approval.

**Status: migration 0126 applied on 31 December 2026 (about 17:25 UTC, schema 126). Do not re-run step 2.** [Apply evidence](../evidence/d1-migration/air-1319-0126-apply-2026-12-31.md); Controller acceptance is not independently reviewed yet. Backfilled 31 December 2026 – 1 January 2027 and compared with no difference ([evidence](../evidence/d1-migration/air-1319-backfill-2027-01-01.md)).

## What is delivered

| Item | Value |
| --- | --- |
| Migration | [`migrations/0126_person_display_name.sql`](../../migrations/0126_person_display_name.sql): one empty table and 12 triggers |
| SHA-256 | `e88651daf6abe4bb9f02465a13e46d2b66b034a838c8099b12e9696665379f5e` |
| Git blob | `c0e682446ff76d2ccb9c52d7fdbf8966dba10f11` |
| Predecessor | schema 125 (`0125_airing_correction.sql`, AIR-1318, applied 31 Dec 2026) |
| Risk class | elevated: additive, but the triggers run inside existing Person writes |

## Compatibility

| Worker | Schema | Behaviour |
| --- | --- | --- |
| previous | before 0126 | unchanged |
| with AIR-1319 | before 0126 | the probe finds no table: writers add no statement, readers derive names as before |
| previous (or rolled back) | after 0126 | writes no row; the triggers delete the row of a changed Person, so nothing goes stale |
| with AIR-1319 | after 0126, before the backfill | a Person without a row is derived live |

An isolate keeps only a positive probe answer (ten minutes), so it starts using the table at its next probe after the apply.

## Steps

1. Deploy the Worker with AIR-1319 (routine delivery).
2. **Apply 0126** (owner GO). Precheck (read only): `SELECT id, version FROM schema_contract` answers 125, no object name starts with `person_display_name`, the file's SHA-256 matches, and the D1 Time Travel bookmark is recorded. Then one attempt, the whole file as one batch: `npx wrangler d1 execute iptv --remote --file=migrations/0126_person_display_name.sql`. A failed or ambiguous answer stops the operation. Read back: `schema_contract.version` is 126; the table `person_display_name` and the 12 triggers `person_display_name_*` exist; the table is empty.
3. **Backfill** (owner GO). Credentials: `D1_BACKFILL_ACCOUNT_ID`, `D1_BACKFILL_API_TOKEN`.
   - The selection is read in bounded, indexed pieces with a pause before each (`--pause <ms>`, default 1000; a lower value takes more of D1 from page reads): the show rows of the current published generation in pages of 1000, the actors of their Films 50 Films at a time, then every member record in Person pages of `--page` (default 100), each checked for a current row. Actors of the current generation are written first; actors only in older generations are written in Person order with everyone else. A later run resumes a stopped one, because a written Person is not selected again; the selection is read again from the start.
   - **Run in a quiet period**: D1 is single-threaded and shared with user page reads. Choose a time when the site is not in use, and avoid the end of the hourly tick.
   - Overload: a read that D1 refuses as overloaded is repeated after 15, 30, 60, 120 and 240 s, then the run stops. A write is repeated the same way only when D1 refused the statement, so nothing was written. A write with an unknown outcome, HTTP 429 included, is not repeated and stops the run; wait for a quieter period and run again. `compare` waits the same way.
   - Progress lines (stage counts and each wait) go to stderr; stdout carries only the final report.
   - Dry run, reads only: `node scripts/person-display-name.mjs backfill`.
   - Run: `node scripts/person-display-name.mjs backfill --apply --confirm apply-person-display-name-backfill`, optionally `--limit <persons>` for a first cohort. Programme actors are written first. A repeat takes only Persons without a current row. `refused` counts Persons a concurrent writer moved twice; run again. `oversized` lists Persons whose fenced write exceeds the statement bound; they stay derived live.
4. **Compare once** (reads only): `node scripts/person-display-name.mjs compare`. Expected: `different` 0 and `missing` 0 apart from Persons written around the run. A stopped comparison continues with `--after <cursor>` from its last progress line. A difference is a defect: stop and report it.

The comparison is repeated once after each change of `PERSON_NAME_RULES_VERSION`, after that change's refill (the same backfill command).

## Rollback and repair

Code rollback needs no schema change. To stop using a suspect projection, empty it (`DELETE FROM person_display_name`, owner GO): every reader then derives live and writers fill it again. The table and triggers are not dropped.

## Later migrations

A migration that rebuilds `person_record`, `person_dimension`, `person_localization_source` or `person_record_alias` recreates the 0126 triggers and empties `person_display_name`; `tests/person-display-name.mjs` requires every trigger after the whole chain.
