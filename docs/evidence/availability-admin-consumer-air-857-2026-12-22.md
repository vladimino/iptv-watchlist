# AIR-857: cost of the Admin snapshot's show read (offline evidence, 22 Dec 2026)

Captured 22 Dec 2026 (UTC). Level L0: a disposable local workerd D1 built from the migration chain, with synthetic rows. No production read or write, no new migration, no flag, Task or Access change, no EPG or Discovery run.

Scope: the Admin consumer of [ADR 0248](../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md) (E5e), card [AIR-857](https://trello.com/c/dGqVvdHr). The inventory and the decision to stop reading the shows are in the [availability reference](../reference/domain/film-availability.md). These are not production measurements.

## Method

`node scripts/air-857-admin-availability-workerd.mjs` builds the database, copies it into a local D1 and sums `meta.rows_read` over the statements of the real reader functions, with the generation check before and after and the digest of the body, as the Admin snapshot does. The database has no `sqlite_stat1`, as production has none. Shape: 15,400 Films, five stored generations of 19,200 rows (290 sealed, the rest Discovery) over about 7,100 Films, 387 members in a sealed document of 1.33 MB. The times are of one local run and include decoding and the digest.

## Result

| Programme part of one Admin snapshot | Statements | `rows_read` | Body, characters | Shows decoded | ms |
| --- | --- | --- | --- | --- | --- |
| Today, replay of the pinned run finished | 8 | 38,144 | 4,371,409 | 19,200 | 398 |
| Today, during the Finds carry-over | 8 | 131,987 | 5,304,662 | 26,404 | 614 |
| After the switch, either state | 5 | 27 | 1,332,422 | 290 | about 110 |

| For comparison | Statements | `rows_read` | ms |
| --- | --- | --- | --- |
| By-film read of 1 member | 10 | 2,186 | 164 |
| By-film read of 25 members (one Admin page) | 14 | 13,812 | 198 |
| By-film read of all 387 members | 134 | 178,270 | 1,274 |
| Show count per channel (`GET /api/admin/channels`), unchanged | 1 | 38,401 | 30 |

## Reading

- **The switch removes three statements** from every request that loads the Admin snapshot: the carry-over probe, the choice of the carried run and the assigned rows.
- **Reading the shows by Film would cost more than today** for the whole snapshot, and nobody would use the result.
- **The rest of the document read stays.** It supplies titles, people and metadata of the members, which are not availability.
- **The carry-over figure depends on the data.** The synthetic generations share few exact slots, so more rows are carried here than two real consecutive publications would leave.
