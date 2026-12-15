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

This section is a planning draft. It is not authorized, and it sends nothing. The preflight permission is spent. A fresh `COUNT(*)` on `film` may be any integer from 0 through 50,000. Pages are recomputed from that count. The measured 15,522 is one count inside that ceiling, not a lock and not a reason for another preflight. Above 50,000 the plan is `film_row_stop` and no page is sent.

`film_external_id.film_id` and `film_alias.film_id` reference `film(id)`. `film_redirect.from_id` is the retired id, not a second Film; `to_film_id` references `film(id)` (`migrations/0001_schema_v1.sql`). The claim and alias pages therefore read the rows of the Films already paged. Redirect pages use the same id bounds, so a retired id that falls outside the first and last Film id is not in those pages. The proof is the sums: claim rows, alias rows and redirect rows across the pages must equal `CLAIMS_COUNT_SQL`, `ALIAS_COUNT_SQL` and `REDIRECT_COUNT_SQL`. A short sum stops the pass. The missing rows are not guessed, and no `VALUE_LOOKUP_SQL` is sent to fill them. `bodyPassPlan` sets `valueLookupStatements` to 0.

For 15,522 Films that is 78 pages, a last page of 122, and no empty film page after it. Each pass sends the film count, the three table counts, and five statements on every non-empty page: `FILM_PAGE_SQL`, `CLAIMS_PAGE_SQL`, `ALIAS_PAGE_SQL`, `ALIAS_RANGE_COUNT_SQL`, `REDIRECT_PAGE_SQL`. That is 394 statements per pass and a cap of 788 across two passes. An exact multiple of 200 adds one empty film statement per pass and no claim, alias or redirect statement for that empty page. The operator does not send statement 789.

`ALIAS_RANGE_COUNT_SQL` counts every alias kind in the page, not only the short codes the alias page returns. If that count, or the number of rows a page statement returns, or that statement's `rows_read`, is above 2,000, the pass stops before the next statement. 2,000 is 200 Films times 10 stored rows. The cumulative `rows_read` stop is the statement cap times 2,000, applied to the responses already in hand. It is not a ceiling inferred from 15,522. The operator also stops before the next statement when the clock already on the receipt is at or past 15 minutes, the same bounded window the migration operators use. Unknown accounting or `rows_written` other than zero stops the same way. There is no retry and no third pass.

`POST /query` with `{sql}` does not attach a bookmark. A bookmark GET may be recorded as a reference. It does not pin these statements, and it does not decide the pass: an unrelated write can move the global bookmark while these tables stay still, and a write to these tables can land between statements without being the only bookmark change. Two passes are a repeatability read. Equal private digests mean the two reads returned the same stored evidence. They do not mean D1 presented one snapshot. A mismatch, a coverage mismatch, or a film count on the second pass other than the first pass's count discards both passes and stops. The digest is not published. This draft does not restore.

The published aggregate, when both passes match, is the decision, the fresh film count, pages, statements, summed counters or null, and the disposition counts. No Film id, lid, title, provenance or digest. S10 is not started.
