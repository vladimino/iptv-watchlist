# AIR-919 (P17c) part 2: whole-candidate consumers, inventory and measured alternatives (12 Dec 2026)

Status: **L0 offline analysis and measurement, no runtime change.** Route stays `legacy`, nothing is wired into the Worker bundle (AIR-921), no production operation, schema, flag, Task or write. This record is the "inventory first" step the Coordinator required before `/api/enrichment/view`, and the concrete measured alternatives for the consumers whose semantics are a whole catalog. Code of part 1 (`readViewEntries`, the P17a facade, the canonical recovery provider contract) is unchanged by it.

## What each remaining consumer actually needs (traced in `src/`, not from memory)

| Consumer | Prediction facts it reads | Key set it iterates | Scoped-by-candidate possible? |
| --- | --- | --- | --- |
| `GET /api/enrichment/view` (`enrichmentView`, `src/enrichment.js:4464`) | per entry: `fingerprint` (`plotMechanics`, `execution`), `prediction` fields, mood facet, `stale` (`freshness.indexed` with the alias-holder film context) | **every key of the derived index**, i.e. every legacy storage id that has a rating, a watchlist flag or a prediction or fingerprint row, plus `aliasHolder` entries added by `watchlistPredictionAliases` | **No, not equivalently.** The response lists keys that exist only because a prediction row exists under that legacy spelling (no catalog or rating row). The candidate set cannot be derived from the owning domains without changing membership. |
| `footerViewIndex` and the footer coverage, collection and new-unseen blocks (`:2611`, `canonicalCoverageSummary`, `footerCollection`, `footerNewUnseen`) | `prediction`, `fingerprintHash`, `impactFeatures` for **catalog and programme film ids** (`index[String(film.id)]`, `index?.[id]` per identity group), currency through `freshness.indexed` | catalog and programme films (candidates) plus ratings/watchlist flags of all entries (Ratings domain, not Prediction) | **Yes in principle**: the prediction lookup is per candidate id. Cost is the issue (below). |
| `src/admin/health.js:114` | only `Object.keys(index).length` (`entries`) and the D1 version token `d1:p<gen>.q<gen>.r<gen>` | the whole key set | **No as a count of keys**: the number counts legacy storage keys, not Films; a canonical count is a different, visible number. A product decision, not an engineering one. |
| `src/admin/limbo.js:79,96` | per queue-listed film: existence of `prediction`, `prediction.generatedAt`, presence of `fingerprintHash` | the ids of the prediction queue document | Yes by queue-listed ids, but the candidate source is the legacy queue document, which is AIR-920 (queue-only diagnostics). Not migrated here to avoid a second queue reader. |
| `moods/diagnostics` (`moodDiagnostics`, `:15`) | the mood facet of every entry's fingerprint and prediction, counted across the catalog | every key of the index | **No equivalently**: it is a whole-catalog aggregate over labels derived in application code (`canonicalMoodFacet`), not expressible as a bounded read by candidate. |
| `src/worker.js:1662` (rated-admission scan) | `CanonicalRatedAdmission.departedWatchlistLids(view,listedIds)`: Ratings-domain fields (watchlist flags) | whole index | Ratings only; no prediction field. Not a Predictions dependency. |
| `letterboxd-facts` (`ratingsOnly`) | none | n/a | Already independent of Predictions. |

## Measurements (synthetic L0, `scripts/prediction-view-scoped-measure.mjs`, the shared identity contract, 21,000 Films, every Film has a prediction and a fingerprint)

Scoped reader, candidate set = the keys the consumer would ask for:

| Candidate keys | Statements | Rows read | Reader output (JSON) | Elapsed |
| ---: | ---: | ---: | ---: | ---: |
| 25 | 12 | 86 | 37 KB | 12 ms |
| 5,000 | 1,511 | 16,414 | 7.4 MB | 1.8 s |
| 10,000 | 3,019 | 32,822 | 14.8 MB | 3.4 s |
| 21,000 | 6,055 | 68,638 | 31.2 MB | 6.7 s |

Legacy whole read (`PredictionD1.derivedIndex`, from the baseline record): 14 / 68 statements and 4,012 / 20,012 rows for 2,000 / 10,000 Films, and a `prediction_domain_budget` refusal at 21,000 (hard cap 20,000 rows per table).

Where the statements go: about **87 % are identity** (the shared `resolveFilmIdentityBatch` costs about 0.25 statements per key because it captures at most 16 Films per round), about 7 % are the four view statements per 200 Films. The reader output is not a projected footer record: it carries the full verified payload and fingerprint body of every Film. These are reader-level numbers, **not** whole-endpoint costs: the Ratings overlay, metadata, the catalog and programme reads and serialization are not included, and no peak-heap measurement of the endpoint exists yet.

## Consequence (what is and is not decided here)

1. For the **footer** the semantics permit a candidate-scoped read, but at a catalog-sized candidate set the shared identity contract makes it roughly 45 times the statements of the legacy whole read (6,055 versus 134 at 21,000), on an endpoint the app polls. That is a material resource trade-off, not an engineering detail.
2. For **`/api/enrichment/view`, health `entries` and `moods/diagnostics`** the existing contract is a whole-key-set response or aggregate. Preserving the observable keys without historical holder authority is not possible from the owning domains: a key that exists only because a prediction row exists under a legacy spelling has no owner other than that row.
3. Nothing is capped, dropped, paginated or silently changed. The public API is untouched.

## Alternatives for the Coordinator and owner (quantified, none implemented)

| Option | What it does | Cost and risk | What the owner decides |
| --- | --- | --- | --- |
| **A. Accept the shared identity cost** for the candidate-scoped footer and view | Keep the existing resolver; read per candidate. | 6,055 statements and 6.7 s reader time at 21,000 candidates (measured); output must be projected to the fields the consumer needs to bound the 31 MB. Does not solve `/view`, health `entries` or moods (membership). | Whether a catalog-sized footer read at that statement count is acceptable on the Paid plan, with the whole-endpoint measurement still to be taken. |
| **B. Batch-oriented identity reader in the shared Film/Person contract** | The identity owner adds a keyed batch capture that keeps pair veto, redirects, negative evidence and exact fences (no parallel resolver). | Brings the identity share of the cost down to the number of 16-Film rounds; needs the Film/Person owner and a cutover-grade test set. Not measured yet because it does not exist. | Whether to commission it against the Film/Person owner's roadmap. |
| **C. Define the whole-key-set responses on canonical Films** (`/view`, health `entries`, moods) | A response keyed by `film.id` or a count of Films. | A **public contract and visible-number change** (keys, counts, mood tallies), outside the "no public API change" rule. | Explicit product decision. |
| **D. Keep these consumers on the old authority until P11 and retire with P12/P13** | No new-authority reader for them; they are not the new branch's concern until the cutover removes the old path. | The new branch would still hold a whole-index reader in its ordinary runtime, which ADR 0245's retirement principle forbids to leave at the end; acceptable only with an explicit exit condition. | Whether to accept a bounded, dated compatibility exit for these five. |

Recommendation (engineering, not a product decision): do **not** implement a new whole-key-set reader for `/view`, health and moods; choose between A (with B as the optimization owner) for the footer and C or D for the three membership-defined consumers once the owner answers. Limbo waits for AIR-920's queue boundary.

## What stays open in AIR-919 after this record

- The owner decision above (A to D) and, if the footer is migrated, the whole-endpoint measurement at more than 2,000 candidates (Ratings overlay, metadata, serialization, cold and warm).
- The 70 MB `owner-limbo-memory-production-size` scenario (`tests/footer-memory.mjs`, `scripts/footer-memory-profile.mjs`) and the old-route regression apply to whichever consumer is migrated; none is migrated by this record.
- Rendered UI QA at 1280 and 390 applies only if a UI-visible consumer changes; none does here.
- The canonical recovery provider (P17e) and bundle wiring (AIR-921) are unchanged downstream obligations.

Documentation impact: this record, `docs/evidence/README.md`.
