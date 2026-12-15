# Unified Film admission S9: reconciliation from stored facts

AIR-950. [ADR 0241](../adr/0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) slice S9, as amended by [ADR 0256](../adr/0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) and [ADR 0255](../adr/0255-historical-inferred-letterboxd-tmdb-pairs-are-accepted-by-a-versioned-rule-as-inferred-trusted-claims.md). The classifier is `src/film-admission-historical-reconcile.js`. It is not imported by the Worker. This page authorizes no production read and no S10 apply.

## What is read

Only rows already stored: `film` (`id`, `canonical_identity`), `film_external_id` for schemes `tmdb` and `letterboxd`, `film_alias` of kind `letterboxd_short_code`, and `film_redirect`. No reverse lookup, no upstream call, no title or year match, no re-import. A Film with a trusted TMDB claim and no Letterboxd claim is `no_change` / `lid_absent_allowed`, not a gap and not an S10 candidate. A trusted Letterboxd claim whose provenance is `historical_inferred` / `historical_inferred_v1` is the AIR-930 cohort: `inferred_trusted` and `no_change` (`inferred_trusted_already_applied`), not a new candidate.

## Dispositions

Each Film gets one disposition, in this order:

| Disposition | When |
| --- | --- |
| `conflict` | Unsettled or duplicate trusted claims, identity mismatch, redirect source, unreadable provenance, historical id or stored alias disagreeing with the trusted lid, inferred mark on a row that is not the single trusted lid, or the candidate value already stored on another Film |
| `insufficient_evidence` | A historical `film:<lid>` id or a single stored alias with no single trusted TMDB movie id, or a candidate whose cross-film lookup was not supplied |
| `no_change` | The trusted lid is already present, including the AIR-930 inferred claim, or there is no stored lid fact |
| `lead` | Exactly one trusted TMDB id, no Letterboxd claim, and one valid stored lid (the alias, otherwise the historical id suffix) that no Film already holds. A suffix or alias is not ADR 0184 decision 2 and does not show retirement, so a lead is not an S10 candidate |
| `s10_candidate` | Not assigned by this read. Ratings-link proof and the retirement ledger are outside the stored Film rows read here, and this pass does not add those reads |

A missing lookup key is `lookup_incomplete`. An empty array means the lookup ran. The TMDB lookup must list this Film as the trusted owner. A trusted Letterboxd value that is not a Letterboxd id is `invalid_stored_identifier`, not `no_change`. A lid stored on another Film as a claim, an alias or a historical suffix collides even when that other Film is already a conflict rather than a lead; a `lead` or `no_change` that carries it becomes `proposed_lid_shared`.

Group membership is separate and may overlap: `owner_collision`, `historical_lid_film`, `inferred_trusted` (only the AIR-930 writer shape: source, rule `historical_inferred_v1`, basis, 64-hex evidence key, adr 255 and the same TMDB id), `adr_0184_lead` (a lead whose lid is the stored alias), `lid_absent_allowed`. The published report is counts only. The private digest hashes the stored claims, provenance, aliases, redirect and lookup rows, not the disposition. The report classifies only the lookup rows on those bundles. A lookup that is not in the bundle cannot change the report or the digest. A changed Letterboxd claim or a changed evidence key with the same disposition fails the comparison. The digest is not published.

## Pages, indexes and repeatability

Page size is 200, keyset on `film.id`. One page then reads claims, aliases and redirects with `film_id > lower AND film_id <= upper` (redirects use `from_id`). Each of those statements uses the primary key. The alias page may sort `kind, value` inside that page only, because `film_id` is a range. A candidate value lookup uses `film_external_id_by_scheme_value` with `LIMIT 21` and no `ORDER BY`. The index is `(scheme, value)` on a rowid table, so ordering by `film_id` would sort every match before the limit. The reader sorts the rows it accepts. Twenty-one returned rows are an overflow and the pass stops. The pass also stops if any required index is missing, a page is not strictly ordered by id, a short page is followed by another page, the collected Films do not equal the counted Films, or `film` has more than 50,000 rows (count only; no second pass). Two complete passes must have the same private digest. A mismatch discards the pass. S10 is not started from this report.

## Cost shape

`estimateCost` is an estimate of one forward pass only. It is not a bound and not a total: it does not add the alias range count on top of the alias page, the overflow probe row, index preflight, the terminal empty page, or the second comparison pass. The enforced stop is the `LIMIT 21` lookup probe. The offline fixture records that shape; it is not a production measurement.

## Read-only preflight envelope

This envelope is not authorized by this page. It is the only production read proposed for review. A body pass, a second pass and S10 are outside it. Nothing here is sent until that review accepts the envelope and a separate permission names it. There is no new runtime path: the calls are the existing read-only D1 REST routes. The operator does not retry. `preflightWalk` says which single request may go next; a stop leaves that empty.

Metadata GETs, then SQL. Each is counted in its own total. A missing, non-success or malformed response stops the sequence.

1. `GET /accounts/{account_id}/d1/database/3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. The body must say name `iptv` and uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` (the `DB` binding in `wrangler.jsonc`, the same id as `PRODUCTION_DATABASE_ID`). Any other name or id stops before the bookmark and before SQL.
2. `GET` the same database plus `/time_travel/bookmark`. This is the existing `readBookmark` request in `scripts/published-epg-production.mjs`. D1 query meta does not carry a Time Travel bookmark. Record the bookmark string as the reference for this observation. It does not pin the SQL that follows, and this envelope does not restore or clone.
3. `POST` the same database plus `/query`, one statement: `INDEXES_PRESENT_SQL`, `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?,?,?,?,?)`, bound to `sqlite_autoindex_film_1`, `sqlite_autoindex_film_external_id_1`, `film_external_id_by_scheme_value`, `sqlite_autoindex_film_alias_1`, `sqlite_autoindex_film_redirect_1`. `sqlite_master` is scanned; rows read are not the rows returned. The names must be exactly that set, once each. A missing name, a duplicate, or any other name stops before the count.
4. The same query route, only if step 3 returned a successful exact set and a numeric `rows_read` still within the accounting stop: `SELECT COUNT(*) AS n FROM film`. No `WHERE`, no page, no claim, alias, redirect or value lookup. The cost of `COUNT(*)` is the `rows_read` on its response. It is not inferred from `n`.

Before each SQL submission, the summed `rows_read` of responses already in hand must be a non-negative integer at or under 50,005. Unknown accounting stops, and so does a sum above 50,005. That 50,005 figure is a post-statement accounting stop. It is not a ceiling that can be enforced before D1 executes the statement. Each SQL response must be successful, with an integer `rows_read` of at least zero and `rows_written` of exactly zero. An observed automatic attempt count, when the response supplies one, is recorded and must be a positive integer. The operator adds no retry. `film_count` above 50,000 is `film_row_stop`. `continue` means the indexes matched and the count is inside the stop. It does not authorize the body pass.

Published aggregate, and nothing else: database name, database id, bookmark, the git SHA of the classifier, the decision, `film_count` when the count ran, SQL submissions, metadata GETs, and the receipt from `preflightWalk`. The receipt keeps the counters of the response that stopped the walk. A missing `rows_read`, `rows_written` or attempt count is null: it is not the previous sum and not zero. `startedAt` and `endedAt` are the operator clock on the first and last response already in hand. They are not another request. A missing clock is null, with `timestampsComplete` false. Neither timestamp nor the bookmark pins the SQL. No Film id, lid, title or provenance.

## Body-pass envelope

This envelope is not authorized. The preflight permission is spent. Nothing in this section is sent until a separate permission names it. `bodyPassPlan({filmCount:15522})` is the shape from the measured count. `POST /query` with `{sql}` does not attach a bookmark, so the bookmark GETs are references, not a pinned snapshot. This envelope does not restore.

Order, and stop before the next request:

1. `GET` the database. Name `iptv` and uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, or stop.
2. `GET /time_travel/bookmark`. Record it. It does not pin the SQL.
3. One `SELECT COUNT(*) AS n FROM film`. The result must be 15522. Any other integer is `count_changed` and no page is sent. A missing count stops the same way.
4. Pass 1, then a bookmark GET. If that bookmark differs from the first, discard the pass and do not start pass 2.
5. Pass 2, then a bookmark GET. The private digests must match. A mismatch discards both passes. The digest is not published.

Each pass is 78 pages. The page size is 200, so the last page has 122 rows and no further empty film page is sent. A short page before page 78, a page over 200, an id that is not strictly increasing, or a collected count other than 15522 stops the pass. On every non-empty page the statements are, in order, `FILM_PAGE_SQL`, `CLAIMS_PAGE_SQL`, `ALIAS_PAGE_SQL`, `ALIAS_RANGE_COUNT_SQL`, `REDIRECT_PAGE_SQL`. That is 390 statements per pass and 781 fixed statements with the recount, across two passes. After those five, one `VALUE_LOOKUP_SQL` (`LIMIT 21`, no `ORDER BY`) per distinct scheme and value that page asks about. A probe that returns 21 rows stops the pass; the remaining probes and pages are not sent. The lookup count is not known until the page is read, so it is not folded into the 781.

Each SQL response must be successful, with integer `rows_read` of at least zero and `rows_written` of exactly zero. Unknown accounting stops. There is no `rows_read` ceiling derived from 15522: the preflight sum 16529 is the catalog scan plus the count, and claim, alias and redirect cardinality was not measured. The receipt keeps the counters of the response that stopped the walk. A missing counter is null. `startedAt` and `endedAt` are the operator clock on the responses in hand. The operator does not retry.

The published aggregate is the decision, the recount, pages read, fixed statements, lookup probes, metadata GETs, summed counters or null, the bookmarks, and the disposition counts from `aggregate` when both passes match. No Film id, lid, title, provenance or private digest. S10 is not started.
