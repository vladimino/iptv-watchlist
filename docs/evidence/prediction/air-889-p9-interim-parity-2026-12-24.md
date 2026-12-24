# AIR-889: P9 interim parity of legacy Predictions against the shadow rows (24 December 2026)

Dated evidence, UTC. Read-only. It is **interim**: the legacy authority keeps writing, so it is not cutover proof ([ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decisions 9, 15, 16). It follows the [P8 run](air-926-p8-production-shadow-backfill-2026-12-24.md).

## Method

[`scripts/prediction-shadow-interim-parity.mjs`](../../../scripts/prediction-shadow-interim-parity.mjs) on production D1 `iptv`: 43 `SELECT` queries, 216518 rows read, 0 rows written. No R2 read, operator run, model call, flag or Task.

Independence: the script reads neither the P8 shadow artifact nor the P8 loader or reconciler output as proof. It maps legacy keys to `film.id` with its own SQL rule (trusted TMDB or Letterboxd claim, lid Film row, redirects), recomputes SHA-256 over stored payloads and fingerprint content, and compares rows. It shares with the runtime only the canonical JSON, SHA-256 and queue-document codecs. Reconciliation rows are read only to check that each covered legacy version has one.

## Snapshot

Run 16:48:30 to 16:48:51. The high-water read before and after was identical.

| Item | Value |
| --- | --- |
| Schema | 102 |
| Legacy authority (mode/generation/queue/profile) | `d1/53412/4094/0` |
| Migration control | `open`, journal active, fence epoch 0, new commits 0 |
| Journal high-water; shadow acknowledgement | 5; 4 (`p18:main:53411`) |
| Unacknowledged journal | one commit `p18:main:53412` (queue document save), 0 events |
| Recovery revision | 12 |
| Legacy pointers / fingerprints / lineage rows | 5970 / 5970 / 571; newest pointer 2 December 06:11 |
| Shadow pointers / versions / generations / retry | 3565 / 3568 / 3568 / 82 |

## Coverage

| Count | Value |
| --- | --- |
| Legacy keys; Films (no unmapped or ambiguous key) | 5970; 5944 |
| Films with a shadow pointer | 3565 (3564 `present`, 1 `conflict`) |
| **Films without any shadow prediction** | **2379** (2402 keys) |
| Legacy prediction versions, all Films | 6541 |
| Versions of covered Films, all found in the shadow | 3568 of 3568 |
| **Legacy versions with no shadow version and no reconciliation record** | **2973** (all belong to the 2379 Films) |
| Extra shadow pointers or versions | 0 |

For the 3564 `present` pointers: the current version is the legacy current of a holder of the same Film; payload bytes, hash, rating, probability, confidence, profile, prompt and bound fingerprint hash agree; the current generation is the bound one and agrees in hash, schema, prompt, `generated_at` and invalidation; the fingerprint content digest equals the legacy body digest and the stored bytes hash to it. Differences: 0.

## Difference classes

Set digest: SHA-256 of the sorted member ids joined by newlines.

| Class | Count | Digest | Cause |
| --- | --- | --- | --- |
| Excluded Films (no shadow rows) | 2379 | `b9b0ebff6df7a66d26e44d6f1a38fa2ebc4780bb9dbf3589cddb760a9a9aab89` | Refused by P8 as `unavailable`; broken down below |
| `conflict_pointer` | 1 (`film:MYia`) | `b8a219102eb9bdfcc646be7f590087efb582f84815516eb4731abcde53021bc6` | Known from P8, `reconciler_unresolvable` |
| `missing_retry_validation_summary` | 82 of 82 | `d4768dd6cdb4cbd1938fbf539c166ed93e12d7d0a500182e1fd1c1d7d1bd4953` | **Import defect.** The queue record keeps the summary as `validation`; the import reads `validationSummary`, so the column is null |
| `multi_key_film` (informational) | 3 (`film:1XYA`, `film:MYia`, `film:tmdb:649409`) | `2b6f0b372695f359fb25544bafbaae2ece034bbe23efe48ec5178b4f30fdfe39` | Two legacy keys of one Film |

Other digests: covered Films `4223efcadf83414f0a7be25f4c5defab50e51be56fe3f8e993276124110948b4`; matched versions `c7ccda852a6d6a72b283d39c8f6ad0e3abb249316c8158b60cec4c5c92ce6111`; matched current generations `223851fc82734a2e942c2f95380aa44a8043cd452c7aa289484d5f6faf97c5a9`.

### The 2379 excluded Films

| Observable group | Films |
| --- | --- |
| Current fingerprint has no generation provenance (`produced` null), prediction under taste profile 1 | 2053 |
| The same, profile 2 | 20 |
| A lineage version is bound to another fingerprint than the current one | 283 |
| Other, profile 2 | 23 |

- The groups are what D1 shows. **The body-level cause is not proven**: fingerprint bodies with their evidence map are R2 objects, which this run did not read.
- For the 283: by the loader code, a version without a provable occurrence makes the whole Film `unavailable` (`missing_comparability_fact`), as [AIR-923](air-923-p8-g3-legacy-holder-loader-2026-12-10.md) recorded. ADR 0245 decision 9 says a failing candidate is excluded as `unproven` and kept as evidence, and parity requires zero unaccounted entries.
- No shadow-covered fingerprint lacks provenance: every Film with `produced` null is excluded (the reverse does not hold: other excluded Films have other causes).
- The current prediction body is **intact in D1** for every legacy pointer: the SHA-256 of canonical `display_json` equals `content_sha256` for all 5970 pointers (and for all 571 lineage rows without their `replacedAt`).

## Control state

| Item | Result |
| --- | --- |
| Retry records | 82 in the queue document, 82 shadow rows; attempts, retry time, failure time, kind and last run equal (82 of 82). Validation summary missing in all |
| Recovery intents | 352 in the one existing family (284 `active`, 68 `settled`), every key maps to its canonical Film, no canonical-only row. All 284 `active` intents are past `expires_at` |
| Lineage | 4 shadow rows (2 `conflict_evidence`, 1 `reconciled_dominated`, 1 `reconciled_equivalent`); the 571 legacy lineage rows belong to excluded Films |
| Reconciliation rows | 7136: 3564 current predictions, 3564 bound fingerprints, 4 lineage fingerprints, 4 lineage predictions |
| Assessment table | empty; 2907 shadow payloads carry `confidenceAssessment` inside `payload_json` |
| Basis, profile records, reconciliation decisions | 0, 0, 0 |

## Explicit exclusions

Not compared: stage, manifests, run source, run records, outbox, leases and epoch (P11 drains or catches them up); taste profile content; ADR 0132 assessment sidecars and every other R2 object; Film admission quality; anything written after the high-water above.

## Verdict

Covered current predictions match exactly. Full parity **does not hold**: 2379 Films and 2973 versions are unaccounted, and 82 retry records lost their validation summary. Nothing was repaired, regenerated or suppressed. P11 needs its own fenced final parity.
