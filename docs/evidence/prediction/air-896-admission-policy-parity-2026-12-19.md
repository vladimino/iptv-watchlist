# AIR-896: SQL parity of the content policy and the mint-time gap

Captured 19 Dec 2026 (UTC), pinned to the migration prefix through 0083, L0 (`tests/film-prediction-admission-policy-parity.mjs`, real migrated sqlite stand-in). No production read or write, no schema, no migration, no activation. It follows the Film/Admission answer on [AIR-941](https://trello.com/c/yCMgqpKO) and the executor instruction on [AIR-896](https://trello.com/c/TxzSskSS). It changes no eligibility rule (ADR 0245 decision 4, ADR 0154) and substitutes no approximate admission time.

## 1. The content policy in SQL: exact where decidable, typed unknown elsewhere

The reused predicate is `policyExcludedPresentedFilm` over `admissionPolicy` (not `catalogCleanupPolicy`, not a genre `LIKE`). It reads canonical genres, the presented title, the original title, the aliases and the synopsis, and normalizes the text with NFKC, Unicode case folding (`ё`) and by turning every non-letter, non-digit run into one space.

A **naive** SQL predicate (lower-cased name sets and `LIKE`) diverges from it on ordinary stored input: Cyrillic genre names (`Документальный`, `Музыкальный`) because SQLite `lower()` folds ASCII only, and punctuated phrases (`Live - at`). That shows only that the naive predicate is wrong. It does not show that no exact predicate exists, and the live fence is not imitated.

`canonicalPolicyRelation` (`src/film-prediction-admission-provider.js`) is the exact part, over stored fields only (genres and synopsis of `film_metadata`, the presented title of the best `film_dimension` localization, `film.original_title`, `film_alias`; no EPG):

| Decision | Basis | Exact because |
| --- | --- | --- |
| `documentary` / `clear` by genre | every genre name is a canonical `TMDB_GENRES` name (English or Russian, exact spelling) | the code decides Documentary first and a feature genre before it reads any text; proven equal to the code on all 1,482 single names and pairs |
| `concert` by phrase | a performance phrase (the code's own lists, drift-guarded by the test) found in the **raw** lower-cased text, or in the **normalized** text when the text is ASCII with a small punctuation set | normalization only adds matches, so a raw hit is sufficient; for ASCII text the SQL reproduces the code's normalization |
| `clear` by text | Music alone, TV Movie alone or an empty list, and the text is such ASCII that no phrase matches | same reproduction; the code's `ambiguous` and `unclassified` results stay clear (no new ban) |
| **typed unknown** (the stated remainder) | a spelling outside the vocabulary, a non-array or invalid genres JSON, missing metadata, or a text that did not match a phrase and is not within the decidable ASCII set: Cyrillic or fullwidth text (needs the code's Unicode case and NFKC folding, which SQLite does not provide), ASCII punctuation outside the small set the SQL folds (`/`, `&`, parentheses and others: a conservative narrowing kept to stay under SQLite's parser depth, not a proof that SQL cannot fold it), and space runs longer than the collapse reaches | never reported clear, so a Film the code excludes is not called eligible |

Fixtures (`tests/film-prediction-admission-provider.mjs`, parity asserted against the code wherever the SQL decides): documentary, feature, music feature, actual concert in the original title, an alias, the synopsis and the localized title, a punctuated phrase, the weak token (`ambiguous`), TV Movie with both, one and no phrase, an empty list with both phrases, lower-case Cyrillic phrase (decided concert), upper-case Cyrillic and fullwidth phrases (typed unknown, where the code excludes), missing metadata, metadata update, merge (redirected loser, survivor judged on its own metadata). Limits stated, not hidden: a phrase spanning two stored fields is judged on the fields joined by one space, as the code joins them; the alias order is the stored order (kind, value), not the order of the code's read; the EPG category is not an input. The remainder would be closed by a derived, version-bound class owned by Film Metadata/Enrichment; it is a proposal for its owner, not opened here, and no schema is added.

## 2. No persisted fact separates a mint from an attach

`canonical_write_receipt` of this prefix has no column that says the Film was created by the write (the only creation-like column is `created_at` of the receipt). The unified admission writer asserts `NOT EXISTS (SELECT 1 FROM film ...)` for a mint and `EXISTS` for an attach inside its batch, but that outcome is not stored; both settle as `film_admission`, `applied`, with a planned revision and an applied revision. Therefore the combination `film_admission` / `applied` / revision 0 to 1 / key is not a proof of the mint instant, and a later settlement or an attach must not be presented as creation. A historical merge must neither carry a minimum over nor make the survivor younger.

Disposition: **a nullable admission-clock provider can be known only where a durable discriminator of the route exists; none is demonstrated for these routes, so the honest value is unknown.** This is not a blocker for X1: unknown age affects neither eligibility, readiness, priority nor selection, and no production census or historical backfill is made. Whether Admission can persist or derive the discriminator is for Admission.

## 3. What is delivered instead (dormant, no schema)

`src/film-prediction-admission-provider.js` (imported by no Worker file) composes the `admission` provider and the nullable admission clock, tested by `tests/film-prediction-admission-provider.mjs` on the real prefix through 0083 and the real P5 planner:

- **Structural eligibility, exact in SQL**: trusted non-conflicting TMDB claim (the lid-only exclusion), no conflicting claim, not a redirect source, not retired by an unrestored decision; indexed point reads by Film id.
- **Policy** is read from `canonicalPolicyRelation` (section 1) or a relation supplied by Film Metadata/Enrichment, joined (not nested) to keep the statement shallow for SQLite's parser; `documentary` and `concert` exclude, `clear`, `ambiguous` and `unclassified` do not become a ban. A Film the relation does not decide or lacks has `eligible` NULL and `eligibility_unknown=1`: typed unknown, distinct from a known exclusion and from an unknown age.
- **Admission clock**: NULL for every Film unless a route discriminator proves creation. The first settled `film_admission` receipt only is read, so a later settlement, an attach, the second receipt of a pair and a merge survivor are never taken for the creation. Unknown age never changes `eligible`.
- **Planner**: `src/film-prediction-selection.js` now carries an optional `eligibility_unknown` column. `inspect` returns `eligible: null` and `eligibilityUnknown: true` for it (a known exclusion stays `false`), and a traversal that would end `exhausted` while such a Film exists ends `unknown` with the reason `eligibility_unknown` and the Films named; with no such column nothing changes. This node still wires nothing.

## Reproduce

```bash
node tests/film-prediction-admission-policy-parity.mjs
node tests/film-prediction-admission-provider.mjs
```
