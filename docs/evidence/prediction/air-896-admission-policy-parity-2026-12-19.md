# AIR-896: SQL parity of the content policy and the mint-time gap

Captured 19 Dec 2026 (UTC), pinned to the migration prefix through 0083, L0 (`tests/film-prediction-admission-policy-parity.mjs`, real migrated sqlite stand-in). No production read or write, no schema, no migration, no activation. It follows the Film/Admission answer on [AIR-941](https://trello.com/c/yCMgqpKO) and the executor instruction on [AIR-896](https://trello.com/c/TxzSskSS). It changes no eligibility rule (ADR 0245 decision 4, ADR 0154) and substitutes no approximate admission time.

## 1. The policy is not representable as an exact SQL predicate over the existing fields

The reused predicate is `policyExcludedPresentedFilm` over `admissionPolicy` (not `catalogCleanupPolicy`, not a genre `LIKE`). It normalizes with NFKC, Unicode case folding (`ё`), and by replacing every non-letter, non-digit run with one space before it matches genre names, performance phrases and concert tokens over the title, original title, aliases and synopsis.

The test inserts eight Films and runs the naive SQL a provider could write over `film_metadata.genres_json`, `film.original_title`, `film_alias` and `synopsis` (lower-cased name sets, `LIKE '%live at%'`). SQLite's `lower()` folds ASCII only and the engine has no NFKC or regular-expression replacement.

| Fixture | Code | Naive SQL |
| --- | --- | --- |
| documentary by TMDB id 99, ASCII name, feature, plain ASCII phrase, phrase in an alias with ASCII case | agree | agree |
| documentary genre name in Cyrillic upper case | excluded | **not excluded** |
| documentary genre name in fullwidth characters (NFKC) | excluded | **not excluded** |
| music genre and a phrase separated by punctuation (`Live - at`) | excluded | **not excluded** |

The Cyrillic case is an ordinary stored genre name (`Документальный`, `Музыкальный`) and not a constructed edge: SQLite `lower()` does not fold it, while the code does. The inputs are the canonical shape the code reads (genre ids and names, title, original title, aliases, synopsis). Disposition: **an exact SQL `eligible` over the existing fields is not representable; the gap is recorded and the predicate is not imitated in SQL.** The predicate is not imitated. The minimal basis that would make it exact, stated as a proposal for Film Metadata/Enrichment and not as a decision or a schema: a derived content-policy class per Film, owned and written by Film Metadata/Enrichment from its canonical inputs, bound to the version of the policy and of its inputs (so a policy change or a metadata update or merge invalidates it), read by Predictions by Film id. Predictions keeps the selection. Its typed unknown (not yet derived, or inputs unreadable) must stay distinct from a known exclusion and from an unknown age, and an ambiguous or unclassified result must not become a new product ban. Owner, write lifecycle and the exact parity test belong to that owner; nothing is created here ahead of the proven material gap.

## 2. No persisted fact separates a mint from an attach

`canonical_write_receipt` of this prefix has no column that says the Film was created by the write (the only creation-like column is `created_at` of the receipt). The unified admission writer asserts `NOT EXISTS (SELECT 1 FROM film ...)` for a mint and `EXISTS` for an attach inside its batch, but that outcome is not stored; both settle as `film_admission`, `applied`, with a planned revision and an applied revision. Therefore the combination `film_admission` / `applied` / revision 0 to 1 / key is not a proof of the mint instant, and a later settlement or an attach must not be presented as creation. A historical merge must neither carry a minimum over nor make the survivor younger.

Disposition: **a nullable admission-clock provider can be known only where a durable discriminator of the route exists; none is demonstrated for these routes, so the honest value is unknown.** This is not a blocker for X1: unknown age affects neither eligibility, readiness, priority nor selection, and no production census or historical backfill is made. Whether Admission can persist or derive the discriminator is for Admission.

## 3. What is delivered instead (dormant, no schema)

`src/film-prediction-admission-provider.js` (imported by no Worker file) composes the `admission` provider and the nullable admission clock, tested by `tests/film-prediction-admission-provider.mjs` on the real prefix through 0083 and the real P5 planner:

- **Structural eligibility, exact in SQL**: trusted non-conflicting TMDB claim (the lid-only exclusion), no conflicting claim, not a redirect source, not retired by an unrestored decision; indexed point reads by Film id.
- **Policy** is read from a relation owned by Film Metadata/Enrichment (`documentary` and `concert` exclude; `clear`, `ambiguous`, `unclassified` do not become a ban). With no relation, or a Film missing from it, `eligible` is NULL with `eligibility_unknown=1`: typed unknown, distinct from a known exclusion and from an unknown age. The relation in the test is a labelled fixture, not a schema.
- **Admission clock**: NULL for every Film unless a route discriminator proves creation. The first settled `film_admission` receipt only is read, so a later settlement, an attach, the second receipt of a pair and a merge survivor are never taken for the creation. Unknown age never changes `eligible`.
- **Limit**: the planner still reads `eligible=1` only, so an unknown eligibility is not yet a typed unknown of the traversal. That change to `src/film-prediction-selection.js` is the next step before the provider can be wired; this node wires nothing.

## Reproduce

```bash
node tests/film-prediction-admission-policy-parity.mjs
node tests/film-prediction-admission-provider.mjs
```
