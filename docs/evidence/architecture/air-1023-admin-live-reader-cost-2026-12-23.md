# AIR-1023: cost of the unconnected Admin live reader

23 December 2026. Offline: `node scripts/air-1023-admin-live-workerd.mjs` on a local workerd D1 built from the migration chain, with synthetic data. No production read or write. Time on this machine is not production time, and there is no baseline of the same route here.

**Data.** 387 programme members; each Film one director and 40 actors (one Film 395), from a pool of 9,000; 15,400 Films; 241,102 `person` rows with one record, alias, key and claim each; no owner reviews, no localization rows for People. Real data has more per Person, so Person rows are likely higher in production.

| Read | Statements | Rows read | Records |
| --- | --- | --- | --- |
| All programme Films, one gate | 50 | 8,822 | 387 |
| All programme People (ten-actor cut), one gate | 57 | 136,744 | 4,257 |
| Programme People, one keyset page (keys) | 14 | 20,775 | 500 |
| Facts of that page | 20 | 15,599 | 500 |
| Credit rows of the programme Films (one statement) | 1 | 18,156 | 4,257 holders with the cut |
| The same without the cut (distinct credit holders) | 1 | 16,995 | 9,355 |
| All catalogue, Film page (keys; facts) | 4; 56 | 520; 9,091 | 500 |
| All catalogue, Person page (keys; facts) | 10; 19 | 2,071; 15,597 | 500 |
| Conflict count for the owner (both programme reads, read-only) | 107 | 145,566 | 4,644 |

Query plans of the all-catalogue keysets at these sizes: Films `SEARCH f USING COVERING INDEX sqlite_autoindex_film_1 (id>?)` with a covering-index probe of `film_redirect`; People `SEARCH p USING COVERING INDEX sqlite_autoindex_person_1 (id>?)` with a covering-index probe of `person_record_by_person`.

**Against ADR 0273 section 7.** Every read is under 200 statements. Two Person reads are over a row limit: all programme People (137 thousand against 100,000 for the whole programme overview) and a programme People page (about 36 thousand against 20,000, keys and facts). Film reads and all-catalogue pages are within their limits. The gate belongs to S2 and S3 over production-shaped data.
