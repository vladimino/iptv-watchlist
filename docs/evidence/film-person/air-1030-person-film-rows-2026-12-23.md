# AIR-1030: the two row reads of the Person filmography (offline)

23 December 2026. Local D1 stand-in over the real migration chain, the synthetic world of `tests/person-page-route.mjs`. No production call.

A filmography page adds two statements, each with one bind (the JSON array of the page's Film ids, at most 50), issued beside the existing row reads, so the sequential round trips of a page stay as the test pins them (18 without predictions).

| Read | Access path (`EXPLAIN QUERY PLAN`) |
| --- | --- |
| Directors | `film_person_credit_record` searched by `(film_id, role)`; `person_record` by its key. No table scan of either |
| Link claims | `film_external_id` searched by its primary key `film_id` |

Not measured: live latency and production rows read.
