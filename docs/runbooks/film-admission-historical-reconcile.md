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
| `s10_candidate` | Exactly one trusted TMDB id, no Letterboxd claim, one stored lid (the alias, otherwise the historical id suffix), and that value is not stored on another Film |

Group membership is separate and may overlap: `owner_collision`, `historical_lid_film`, `inferred_trusted`, `adr_0184_repair` (an S10 candidate whose lid is the stored alias), `lid_absent_allowed`. The report counts dispositions, groups, pairwise intersections and the candidate total. Evidence publishes aggregates only.

## Pages, indexes and repeatability

Page size is 200, keyset on `film.id`. One page then reads claims, aliases and redirects with `film_id > lower AND film_id <= upper` (redirects use `from_id`). Each of those statements uses the primary key. The alias page may sort `kind, value` inside that page only, because `film_id` is a range. A candidate value lookup uses `film_external_id_by_scheme_value`. The pass stops if any required index is missing, a page is not strictly ordered by id, a short page is followed by another page, or `film` has more than 50,000 rows (count only; no second pass). Two complete passes must produce the same aggregate and the same ordered candidate ids. A mismatch discards the candidate list. S10 is not started from this report.

## Cost shape

Statements are `4 * ceil(films / 200)` plus one indexed lookup per candidate value that is actually checked. Rows read are bounded by the Film page, the claims, aliases and redirects of those ids, and the lookup rows. The offline fixture records the shape; it is not a production measurement. The first production step, if separately allowed, is the index presence check and `COUNT(*)` on `film` only, then a stop if the count exceeds 50,000.
