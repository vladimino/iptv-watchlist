# AIR-946 O3: identity-proof conflict seek

14 Dec 2026. Offline only. No production read or write.

## Statement

`catalogFilmIdentityProofs` reads other claims of the asked Films with `IDENTITY_PROOF_STATEMENTS.other` in `src/canonical-catalog-reader.js`. That is the conflict self-join on `film_external_id`. The Insights windows named a statement of about 1.4 million reads per execution (271.61M/194 and 214.68M/152). This file matches the code path. It does not replay production SQL text, so the attribution is the statement shape, not a captured fingerprint.

The previous form joined `film_external_id` to itself and filtered `film_id IN (json_each)`. On the indexes that already exist (`PRIMARY KEY (film_id, scheme, value)`, `film_external_id_one_trusted`, `film_external_id_by_scheme_value`), SQLite 3.45 planned it as `SEARCH o USING INDEX film_external_id_by_scheme_value (scheme=?)`: one walk of every `tmdb` and `letterboxd` entry, then a probe of the asked ids.

## Change

The same predicates now start at `json_each` of the asked ids (`CROSS JOIN`, so the planner cannot put the catalogue on the left) and seek `film_external_id_by_scheme_value (scheme=? AND value=?)`. No new index, flag, cache or probe. Trusted, untrusted and conflicting rows of the same key still count. A competing claim on another Film still counts. The caller's commit-time checks are unchanged.

Film/Person schema inventory stays the AIR-916 reuse: a positive answer inside `env.gateReuse` skips `sqlite_master` and `schema_contract`; the marker, fence and baseline rows stay fresh. This slice does not add another cache.

## Measurement

SQLite 3.45.1, 4,000 Films, 8,003 claim rows (two trusted claims each, plus one untrusted lid collision, one untrusted movie collision, one `imdb` row). One chunk of 80 ids, the same two collision rows before and after.

| Form | Plan on `o` | Virtual Machine Steps | Fullscan Steps |
| --- | --- | --- | --- |
| Previous join | `film_external_id_by_scheme_value (scheme=?)` | 3,919,001 | 0 |
| Asked-key seek | `film_external_id_by_scheme_value (scheme=? AND value=?)` | 5,093 | 0 |

These are SQLite VM steps on a fixture. They are not D1 billed reads. A larger 20,000-Film copy (40,002 claims, same 80 ids) was 19,583,001 steps before and 5,093 after, with the same two collision rows. Natural Insights acceptance of the deployed statement is separate.
