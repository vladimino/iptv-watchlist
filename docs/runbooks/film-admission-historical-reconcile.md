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

`estimateCost` is an estimate of one forward pass only. It is not a bound and not a total: it does not add the alias range count on top of the alias page, the overflow probe row, index preflight, the terminal empty page, or the second comparison pass. The enforced stop is the `LIMIT 21` lookup probe. The offline fixture records that shape; it is not a production measurement. ## Read-only preflight envelope

This envelope is not authorized by this page. It is the only production read proposed for review. A body pass, a second pass and S10 are outside it. Nothing here is sent until that review accepts the envelope and a separate permission names it.

Identity, checked before any statement and again on the answer:

- D1 database name `iptv`, database id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` (the `DB` binding in `wrangler.jsonc`, the same id as `PRODUCTION_DATABASE_ID`). A different id or name stops the preflight with nothing further read.
- The snapshot is the Time Travel bookmark on the meta of the first successful statement (`readBookmark` in `scripts/published-epg-production.mjs` is the existing reader; this envelope does not restore). Record that bookmark. Do not issue a statement whose only purpose is a second bookmark.

Statements, in order, each one read, then stop. The list is `preflightPlan()`:

1. `INDEX_PRESENT_SQL` once per required index, five point reads: `sqlite_autoindex_film_1`, `sqlite_autoindex_film_external_id_1`, `film_external_id_by_scheme_value`, `sqlite_autoindex_film_alias_1`, `sqlite_autoindex_film_redirect_1`. Each must return exactly one row. A missing index stops before the count.
2. `FILM_COUNT_SQL`: `SELECT COUNT(*) AS n FROM film`. One primary-key walk. No `WHERE`, no page, no claim, alias, redirect or value lookup.

Accounting and stop. The cap is six statements. Record `meta.rows_read` for each. `preflightDecision` returns `missing_index`, `count_unreadable`, `film_row_stop` when the count is above 50,000, or `rows_read_stop` when the summed `rows_read` is above 50,005 (the count plus one row for each index probe). `continue` means the count is inside the stop and the indexes exist. It does not authorize the body pass. The body pass needs its own envelope after this count is known.

Published aggregate, and nothing else: database name, database id, bookmark, the git SHA of the classifier, five index booleans, `film_count`, statement count, summed `rows_read`, and the decision. No Film id, lid, title or provenance.
