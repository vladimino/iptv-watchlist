# Owner Film title entries in production

25 December 2026, read-only `SELECT` on the production D1 `owner_review_entry` (with `film_redirect` and `film_external_id`). No write.

| Fact | Count |
| --- | --- |
| Film entries | 4 |
| Entries keyed `tmdb_tv:<n>` | 0 |
| Entries whose Film holds a `tmdb_tv` claim | 0 |
| Films with two or more entries, redirects followed | 0 |

Result: no old series title entry can start showing after a save, and no Film is in the two-entry state. The counts hold for this moment only.
