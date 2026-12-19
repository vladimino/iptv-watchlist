# AIR-964 / OPT-1: measured retain of Canonical Person domain writes

19 Dec 2026, read-only. Disposition: **retain**. No writer change, no mirror removal, no retirement.

Sources: Cloudflare GraphQL Analytics `d1QueriesAdaptiveGroups` and `d1AnalyticsAdaptiveGroups` on database `iptv` (`3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`), UTC day 2026-12-18; offline caller mapping on `origin/main` `7f4952d0`. Sampled Analytics, not Billing. Billing was not called. No production SQL, no D1/R2 write, no forced workload.

## Scope

Canonical Person domain writes only: credits, the compatibility mirror, Person, revisions and claims. Receipts/CAS, Search and identity resolution belong to AIR-965, AIR-966 and AIR-967.

Related live cards on 19 Dec: [AIR-764](https://trello.com/c/wrfVmBBM) remains `В процессе`; G8 OPEN; `person_reader.ready=false`; no O3 activation. Merged [#1699](https://github.com/vladimino/iptv-watchlist/pull/1699) is the read-only credits-basis comparator. Open [#1701](https://github.com/vladimino/iptv-watchlist/pull/1701) is the next AIR-764 G8 offline slice, not a Person writer change. [AIR-766](https://trello.com/c/cocZEyqV) and [AIR-767](https://trello.com/c/Gd9DPm5m) remain `Нужно сделать`. Retirement was not started.

## Write families, 18 Dec UTC

The first ranking was `sum_rowsWritten_DESC`, limit 12, then the same ranking at limit 20. The six families named on [AIR-964](https://trello.com/c/zELVaYmP) sum to **1,136,165** rows written:

| Family | Executions | Rows written | Writes / execution | Schema write units |
| --- | ---: | ---: | ---: | --- |
| `INSERT INTO film_person_credit_record … SELECT … 'legacy'` | 2,781 | 516,702 | 185.8 | PK + 4 indexes (`by_person`, `by_film`, `by_record`, `by_rank`) |
| `INSERT INTO film_person_credit … WHERE NOT EXISTS` | 3,267 | 360,816 | 110.4 | PK + unique order + `by_person` = 4 |
| `INSERT INTO person_record … ON CONFLICT DO NOTHING` | 25,670 | 77,010 | 3.00 | PK + `by_person` |
| `INSERT INTO person … ON CONFLICT DO UPDATE` | 23,983 | 71,949 | 3.00 | PK + unique `role_id` |
| Person `canonical_revision` bump of credited holders | 2,515 | 59,800 | 23.8 | PK `(kind,id)` |
| `INSERT INTO person_key_claim … ON CONFLICT DO NOTHING` | 25,078 | 49,888 | 1.99 | PK `(scheme,value)` |

`film_person_credit` 360,816 / 4 = 90,204 inserted credit rows. Mirror 516,702 / 6 ≈ 86,117 rows, slightly fewer, consistent with mirror suppression when a named-source contribution already exists. `person` and `person_record` write exactly 3 rows per execution: those statements inserted or updated real rows.

Adjacent, not in the card's six: `INSERT INTO canonical_revision … VALUES … ON CONFLICT DO UPDATE` 24,034 executions / 45,731 writes. `canonical_write_receipt` and `film_person_cas` are OPT-2. `film_search_term` is OPT-3.

This session's day total: 2,125,205 writes / 446.95M reads. [AIR-946](https://trello.com/c/HMHo39uc) recorded 2.334M writes / 410.16M reads for the same UTC day. The difference is sampled Analytics, not a second baseline.

## Claim DELETE, 18 Dec UTC

A write ranking hides statements that execute and write 0 rows. A later filter `query_like: "%DELETE FROM person_key_claim%"` on the same UTC day returned two shapes, both **0 rows written**:

| Executions | Rows read | Rows written | Visible prefix |
| ---: | ---: | ---: | --- |
| 20,999 | 63,585 | 0 | `DELETE FROM person_key_claim WHERE (scheme,value) IN (… json_each(?) …)` |
| 1,862 | 626,627 | 0 | `DELETE FROM person_key_claim WHERE (scheme,value) IN (… json_each(?) UNION SELECT …)` |

`claimsOfKeys` in `src/canonical-person-key.js` deletes a claim only when the stored holder is no longer the derived holder, then inserts with `ON CONFLICT DO NOTHING`. Zero writes means those executions removed no claim row. The 20,999-execution shape matches `claimsOfList` (`json_each(?)` only). The 1,862-execution shape matches the credit-shadow `claimsOfKeys` call in `creditShadowStatements`: `json_each(?) UNION SELECT scheme,value FROM person_record_external_id WHERE record_id IN (SELECT value FROM json_each(?))`. `keysOfPersonsSql` is a different statement: it binds `person_id IN (?,?,…)` and has no `json_each`. The same day's filter for `DELETE FROM film_person_credit` returned no group.

These DELETE executions are not a write hotspot. Their reads are recorded here and are not an OPT-1 write change.

## Offline caller mapping (`origin/main` `7f4952d0`)

Standing credit writer: `mutateFilm` → `creditStatements` (`WHERE NOT EXISTS`) then `creditShadowStatements` (`mirrorStatement` with `NOT EXISTS`, holder revision bump, `claimsOfKeys`). Standing Person writer: `mutatePerson` then the Person shadow. Catalog Enrichment Producer credits and persons go through `runUnit` replay (`unitOperation(FILM_CREDITS_OPERATION).replay` and `personMutationOperation().replay`), not through `applyFilmCredits` / `applyPersonMutation`.

Producers already skip unchanged work before a batch:

- `planCredits`: upsert only missing `(person, role)`; `noop` writes nothing.
- `planPersonMutation`: pass only missing external ids and aliases; an existing row with nothing missing is `noop`.
- `recordPersonState`: a content-identical replay returns without a batch.

Credit INSERT and mirror INSERT therefore record new membership. Dual write of `film_person_credit` and `film_person_credit_record` is the required compatibility shadow until authorized O3/O5 retirement. Removing the mirror now would duplicate AIR-766/AIR-767.

Person revision bumps on a credit write are the merge/split fence. Claims are the derived native-first shadow. `mutatePerson` upserts the `person` row on a real unit; the producer calls it only to create or to add missing ids/aliases.

## Authority limitation

This session did not run production SQL and did not read the live `canonical_person_authority` marker. Live AIR-764 comments on 18–19 Dec: G8 OPEN, `person_reader.ready=false`, cutover not requested. Dual write does not depend on that unread marker: the compatibility mirror stays required until authorized retirement.

## Verdict

No proven unnecessary Person/credit domain write. Measured retain. The successor for the dual credit representation remains the already planned Person retirement stream, not OPT-1. No material product or architecture fork.

Limitations: sampled Analytics; no per-producer attribution of the 18 Dec executions; live authority marker unread; index amplification inferred from schema, not from D1 `meta`.
