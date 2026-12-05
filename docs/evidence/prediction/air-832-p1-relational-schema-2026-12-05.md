# AIR-832: D1-native Predictions P1, inert relational schema and migration 0062

Captured 5 Dec 2026 (UTC) on `main` `0bf18e9` plus this branch. Level L0: local files and scratch sqlite only. No production read or write, no apply, no backfill, no model, TMDB, sync or discovery call, no Task, flag or Access change, no retry or lease change. No runtime source changed.

Scope: node P1 of [ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) (Accepted, normative and unchanged here). It adds `migrations/0062_film_predictions_relational.sql`, the schema contract in the [D1 schema reference](../../reference/data/d1-schema.md#relational-predictions-model-keyed-by-filmid-schema-v62-not-applied) and `tests/migration-0062-film-predictions.mjs`. It does not start P2 (repository), P7 (apply), P8 (backfill) or any later node, and does not touch AIR-748 or PR #1222.

## What was delivered

Eleven empty STRICT tables, one foreign key to `film.id`, written to nothing but `schema_contract`: fingerprint content, generation occurrence, version (exact generation binding), assessment, basis, pointer, lineage, reconciliation, retry, and a D1-native profile record with its body chunks. The table contract, constraints and justified indexes are in the schema reference; this page records the decisions the card left to the schema, the measurements and the proof.

## Decisions taken inside the approved ADR (no new material decision)

| Question | Choice | Why |
| --- | --- | --- |
| Number and predecessor | `0062`, exact predecessor version 61 (the chain on `main` ends at `0061_typed_refusal_ledger.sql`; this file was `0061` and was renumbered after the typed refusal ledger (AIR-830) took 61 at merge) | `0061_typed_refusal_ledger.sql` merged first; open PRs still carry `0061_event_authority.sql` and `0061_person_enrichment.sql`, so whichever merges next may take 62 and force another renumber with an exact predecessor. The on-hold files reserve no number. Whichever merges second is renumbered with an exact predecessor; this file's guard names 60 and its table set |
| Partial schema | Refuse when any object in the `film_prediction_*`, `prediction_profile_record*` or `prediction_profile_chunk*` name space exists, or any of the twelve dependency tables, three dependency indexes or the downgrade trigger is missing | Fail closed before the first object is created; refusal leaves the database byte-identical (dump compared) |
| Content versus occurrence | Two tables. Content `(film_id, hash)`; occurrence `(film_id, generation_event_id)` with a unique replay identity `(film_id, run_id, input_digest, discriminator)` | ADR decision 2: equal content is one row, occurrences are never deduplicated by content; an independent regeneration of identical content is a new row |
| Exact binding | One composite foreign key from the version to `(film_id, generation_event_id, fingerprint_hash, schema_version)` of the generation | The binding of ADR decision 2 is enforced by the schema, so a version cannot be bound to another hash, schema version or Film |
| Pointer | Two independent references (`version_id`, `current_fingerprint_generation_id`), state `present` or `conflict` | Decision 2: a later generation of identical content moves only the second reference and never rewrites the prediction's binding |
| Invalidation | The one mutation of an occurrence, `invalidated_at` NULL to a value, enforced by a trigger that compares every other column | Decision 2: invalidation applies to the occurrence it names, never to a shared content row |
| Basis storage | Per-field columns that hold the values the Film domain already keeps (`film_metadata_field.value_digest`, a content signature of `film_person_credit`, `film.original_title`; **not** `film_metadata.people_version`, a format stamp), owner is exactly one version or one generation, roles `generated_with` and `observed_baseline` | Decision 7: indexed comparison with no hashing in SQL. The original title has no digest in the Film domain, so its value is stored and compared directly rather than adding a projection |
| Baseline | Only `observed_unproven_interval` is admitted as a baseline status; a trigger refuses a baseline beside a real `generated_with` of the same owner | Decision 7, B1: observed, never `generated_with`, never overwrites. A second baseline status would need a decision this card does not have; a later additive card can add one |
| Verdict memo | **Not created** | ADR section 3: only if the schema card proves the need offline. The offline selection fixtures show the predicate and the keyed per-candidate probes, not an evaluation cost that the memo would remove; P5 may add it additively with its own measurement |
| Metadata material-version projection | **Not created** | Decision 10: only if the Film domain has no reusable per-Film version. the per-field `value_digest`, the `film_person_credit` rows and `film.original_title` exist |
| Retry or hold | One table keyed by `film.id`, `attempts >= 1`, success deletes the row | ADR 0152 and decision 10: the one piece of the old queue document that cannot be recomputed. The budget of ten stays in code (no number is baked into the schema) |
| Recovery intents, leases, runs, stages, outbox | Unchanged existing tables | Decision 2: existing families, film keys become `film.id` in their own cards. P5 reads a denial from the existing intent table |
| Profile body | D1-native `prediction_profile_record` header plus bounded chunk rows; no R2 key for a new version | Decision 11 (no R2 dependency for a profile body). The legacy header has `r2_key NOT NULL`, so chunks could not hang off it without an R2 object; the new header carries its own `content_sha256`, size and chunk count, keeps a dormant `active` flag, and holds the historical R2 key only as evidence of an import. The legacy header keeps serving until P11 |

## Corrections after the independent review (same PR)

An independent review of the first revision returned four blocking findings; each is fixed in this PR with a regression on the real schema, within the P1 scope and with no new owner decision.

| Finding | Correction | Regression |
| --- | --- | --- |
| Legacy generation provenance was lossy (known `generated` or `partial` records forced to `unknown`; `restored` unrepresented) | The generation table keeps `origin` (`submit` or `legacy_import`), `prompt_version_source` (`recorded` or `defaulted_absent`) and the verbatim `legacy_record_json`. A known generated or partial record keeps its stamp, `generatedAt` and fields; only a record proving nothing is `unknown`. A restoration is not an occurrence: it is reconciliation evidence only, and a version known only through a restoration stays unproven. The submit invariant (run, digest, recorded stamp, `generatedAt`) is unchanged | Legacy-record-shape fixtures (generated with stamp, generated with absent stamp, partial with fields, restored) round-trip losslessly; the P0 scenarios load their historical generations as `legacy_import` with their known provenance |
| `credits_version` mirrored `film_metadata.people_version`, a format stamp that a credits replacement leaves unchanged (false negative) | `credits_signature`: the ordered `role:person_id` list of `film_person_credit`, read through the existing `film_person_credit_order` index | A credits replacement and a reorder, with `people_version` unchanged, are detected; a display-only change and a person-row touch are not; the plan walks `film_person_credit_order` by `film_id` and scans no catalog table |
| The predecessor guard checked fewer objects than the migration depends on | The guard names twelve dependency tables, three dependency indexes and the downgrade trigger, and the profile record and chunk name space | Every missing table and index is refused with the database unchanged; partial profile record and chunk names are refused |
| Profile chunks hung off `prediction_profile`, whose `r2_key` is NOT NULL, so a D1-native version needed an R2 object | `prediction_profile_record` and `prediction_profile_chunk` with no R2 key for a new version | A profile at the validator bound is stored, reassembled and verified with no legacy header and no R2 key; an import keeps the key as evidence only; the legacy header rows stay byte-identical |

Also: the claim that selection predicates are indexed is now scoped. The offline plans cover the pointer, version, generation and retry probes and the basis comparison. The recovery-denial predicate is **deferred to P5**, because `prediction_recovery_intent` is keyed by the legacy film key. Open for P3: whether a Person display-name change is a material credits change (the signature carries no names).

## Measurements

### Profile body (decision 11)

The accepted text said the validators the trace found cap no profile size. Reading `validateProfile` (`src/enrichment.js`) found a cap: `JSON.stringify(profile).length > 60000` is rejected as `Profile too large`. The test pins that constant from the source. The per-field maxima alone allow about 220,000 characters, so the 60,000 bound is the binding one. This corrects an observation in the ADR trace, not its decision (the decision already allowed bounded chunk rows for the case of a cap or its absence); the ADR text is unchanged.

| Fixture | Profile JSON characters | Stored record bytes (UTF-8) | Chunk rows of 32,768 bytes | Largest chunk statement |
| --- | --- | --- | --- | --- |
| Largest valid profile, ASCII | 59,988 | 60,224 | 2 | 32,852 bytes |
| Largest valid profile, 3-byte alphabet | 59,988 | 178,586 | 6 | 32,851 bytes |

Both round-trip losslessly through the real tables (`prediction_profile_record` plus chunks, no legacy header and no R2 key) and verify against the record `content_sha256`. 32,768 bytes is an internal engineering parameter; the schema bound is 65,536 bytes per chunk, below the 100 KB D1 statement limit. R2 is not needed for profile bodies. These are offline fixture measurements, not production sizes; no production read was made and none is needed for this decision.

### Other bounds taken from existing validators

Fingerprint body at most 12,000 characters, assessment at most 3,000 bytes (counted in bytes, a Cyrillic fixture proves it), prediction rating on the 0.5 to 5 half-star step, `probability_4plus` 0 to 1, confidence `low`, `medium` or `high`. No new cap was invented; none of these is a throughput limit.

## Proof

`node tests/migration-0062-film-predictions.mjs` (core suite) on the full real migration chain and scratch sqlite:

- **Clean apply and refusals.** From a complete version 61 the apply adds exactly the eleven tables, their indexes and the guard triggers, removes nothing, leaves every existing object definition and every legacy row (Film, `prediction_pointer`, `prediction_profile`, `prediction_fingerprint`, `prediction_lineage`, `prediction_queue`, the authority row) byte-identical and writes no row into a new table. It is refused, with the database unchanged, on version 59, a missing contract, a missing dependency, version 61 already, a missing downgrade guard, a second apply and every partial-schema case (each new table, a taken index name, a stray `film_prediction_*` table or trigger). The full discovered chain ends at its own terminal version and contains the new objects.
- **Inert.** No file under `src/` or `scripts/` references the new objects. The existing suites run unchanged on the chain that now contains them.
- **Constraints.** Foreign keys (unknown Film, another Film's content, generation, version, pointer target), unique keys (replay identity, one pointer per Film, one basis per owner and role), CHECKs (hash shape, JSON validity, size bounds, `produced` and `origin` consistency, one basis owner, pointer state shapes), and immutability of version, content, assessment, basis, lineage, reconciliation and profile chunks by trigger; `invalidated_at` is the one allowed update, once.
- **Content versus generation.** Two occurrences of identical content are two generation rows over one content row; an exact replay under another event id is refused by the replay index, an independent regeneration with a new discriminator is accepted; invalidating one occurrence leaves its sibling and the content untouched; the P0 ledger cases run against the real constraints and agree with the P0 ledger oracle on events, content rows, current generation and invalidated occurrences.
- **Exact binding and pointer.** Bindings to another hash, schema version or Film are refused; after an identical-content regeneration the pointer keeps the version bound to the original (now invalidated) occurrence and names the later one as the current usable generation; a pointer cannot name another Film's version or generation; the owner of a pointer cannot change; the current version cannot be written as lineage.
- **Basis semantics.** One owner (version or generation), closed roles, unknown facts stay NULL, a baseline is refused beside a real `generated_with` of the same owner. A scratch Film domain shows the indexed comparison: unchanged input gives no work, a display-only change (poster, source URL) gives none, a changed synopsis, `people_version` or original title is detected; the comparison plan is keyed `SEARCH` probes only.
- **P0 fixtures in the real tables.** Every proven-Film scenario of the P0 identity fixtures (Outbreak spellings, three holders, differing hashes with equal outcome, retired with survivor, multiple generation occurrences, legacy missing provenance) is loaded by a test-local loader (not a repository). Prediction versions, generation occurrences and content rows equal the inventory, each version and each occurrence has exactly one reconciliation row, chosen current plus lineage accounts every version with zero unaccounted entries, the single pointer is owned by the one `film.id` and bound to the original generation, and a legacy generation is stored as `unknown` with prompt version 1 and no run. A fenced holder (unresolved, conflicting, TV key, retired without survivor) writes nothing.
- **Query plans (ADR section 3).** `EXPLAIN QUERY PLAN` on the real schema: a read by Film and a keyed read of N Films are primary-key searches; the payload read through the pointer is two primary-key probes; the no-false-negative necessary condition runs as `film` in id order (keyset, no sort) with the pointer, version, current generation and retry row as keyed probes; lineage history, retry exhaustion count, next retry, conflict diagnostics, replay lookup, generations of a content, basis by owner, reconciliation of a Film and the profile body are index or key searches with no full table scan.

Existing suites: `npm test` (core) and the remainder of `npm run test:all` results are recorded in the PR; the hooks and `npm run build` ran on the final checkout.

## Not proven here, and why

- **Runtime conformance.** Nothing reads or writes the schema; the P0 oracle and the test-local loader prove the schema can hold and account the ADR model, not that any runtime does. P2 to P6 prove behavior with their own adapters against the P0 harness.
- **Production apply.** Not attempted and not authorized (P7 is an owner-gated L2 operation). The migration has not been run against the production database or its D1 engine; the offline engine is the sqlite CLI the other migration tests use. D1-specific limits (100 bound parameters, 100 KB statement, row size) were applied as bounds in the design and the chunk measurement, not exercised on D1.
- **Production sizes and the number of genuine historical conflicts.** Unmeasured by design (ADR uncertainty list); no production read.
- **Verdict memo need.** Not shown; deferred to P5 with its own measurement.

Documentation impact: `migrations/README.md`, `docs/reference/data/d1-schema.md`, `docs/architecture/persistence-and-migration.md`, this page and the evidence registries. No Mermaid diagram changed.

[Registry](../README.md). No production write is authorized.
