# AIR-591 third slice: older journal-only identities, body and source digests, stage (28-29 Nov 2026)

Scope: the third L0 slice of [AIR-591](https://trello.com/c/4QzVYakE), after the [second slice](air-591-functional-performance-readback-2026-11-28.md). Sources: audited `GET /api/events` (owner's Access session, paged newest first), `SELECT`-only statements on D1 `iptv`, read-only GETs of immutable prediction bodies in R2 bucket `iptv` through the Cloudflare API connector, and Worker telemetry (`dry: true`). No Task, run, flag, lease, R2 or D1 write, no manual start. Film ids, bodies, run ids in full and tokens are not recorded.

Pins: journal paged to its end on 28 Nov at about 23:25 UTC (90 pages, 1,800 items, 1,797 distinct ids, oldest `at` 2026-10-02T22:28Z, newest 2026-11-28T23:00:00Z); outbox and run identities exported with `SELECT` at about 23:30Z; the first-pass pins of stage, outbox and runs are T4 = 2026-11-28T23:18:45Z. The 2026-11-29 review revision re-ran the digest recomputations after 00:25 Madrid on 29 Nov.

## Older journal-only identities

Population. Journal items with an `enrichment*` or `prediction*` id, `at` before the activation (2026-11-24T08:22:18.521Z), whose id is not an `event_id` of the 935 outbox rows (all 935 are `delivered`: 563 plain `enrichment-<runId>` stop, 207 `prediction-start-<runId>` start, 157 `enrichment-skipped-<uuid>` skipped, 8 `enrichment-blocked-<n>` stop; none of the progress form). All 935 outbox identities occur in the journal (0 missing). The journal read reaches 2 Oct, so there are **213** such items here; the second slice, which paged to 11 Oct only, counted 196. The oldest outbox `at` is 2026-10-12T07:41:47Z.

| Form | Run document | Outbox rows of that run | Items |
| --- | --- | --- | --- |
| plain terminal `enrichment-<runId>` | `batch_v2` (13 runs, 14-15 Nov, all `complete`) | `start` row only | 13 |
| plain terminal | no `protocol` field | `start` row only | 89 |
| plain terminal | no `protocol` field | none; item older than the oldest outbox `at` | 25 |
| `enrichment-<runId>-progress-N` | no `protocol` field | `start` and `stop` rows | 16 |
| `enrichment-<runId>-progress-N` | no `protocol` field | `start` row only | 54 |
| `enrichment-<runId>-progress-N` | no `protocol` field | none | 1 |
| `enrichment-blocked-<n>` (no run id) | none | none | 15 |

Every referenced run id has a `prediction_run` document (0 without). The last journal-only item is at 2026-11-15T18:08:12Z.

Reading, with its limits:

- Progress items (71): no progress identity exists among the 935 outbox rows, which is consistent with [ADR 0146](../../adr/0146-batch-v2-single-terminal-prediction-event.md) and [ADR 0194](../../adr/0194-prediction-auxiliary-state-d1-checkpoint-and-outbox.md) importing start and stop delivery records. This is the observed population, not a reading of the delivery records.
- Plain terminal items (127) are **not** excluded. The outbox does hold 563 plain terminal identities, so the form can have a delivery record. For 102 of the 127 (89 pre-v2 and the 13 early `batch_v2` runs) the run has a `start` row but no `stop` row; whether a stop delivery record ever existed for them cannot be told from D1 and the journal. Age and protocol do not establish exclusion (ADR 0146 decision 5 keeps the v5 start, progress and stop path and the existing outbox). The 25 older than the oldest outbox `at` have no row of any kind.
- Blocked-scheduled items (15): 8 `enrichment-blocked-<n>` identities are in the outbox as `stop` rows (dated 5-16 Nov), the 15 journal-only ones are earlier (from 24 Oct); same open status.
- The AIR-554 verified capture and import records and the frozen scoped delivery-record inventory were not available to this pass, and nothing was created or read with a credential. Reconciling these 127 plain and 15 blocked identities against those records is **OPEN**. No backfill and no defect is claimed or required.
- What is established: import parity of the 851 captured records (second slice) is a separate fact from historical journal coverage, and no post-cutover discrepancy was found (84 of 84, both directions). The remaining journal-only identities are not proven outside the outbox contract.

## Immutable prediction bodies

Predicate: `SELECT film_id, predicted_rating, r2_key, content_sha256 FROM prediction_pointer WHERE updated_at >= '2026-11-28T18:58:00Z' ORDER BY updated_at, film_id` (36 rows). Each `r2_key` (all of the form `enrichment/films/tmdb_N/predictions/versions/<hash>.json`) was read with a GET of the R2 object. The connector returns parsed JSON, so raw bytes were not hashed. Digest contract (`src/prediction-d1.js` `sha256`): SHA-256 of the UTF-8 `JSON.stringify` of the recursively key-sorted object, which is what was recomputed.

| Check | Result |
| --- | --- |
| Object readable | 36 of 36, 0 errors |
| Canonical-object digest equals `content_sha256` | 36 of 36, 0 mismatches |
| Plain `JSON.stringify` order also equals it (bodies are stored in canonical order) | 36 of 36 |
| `body.filmId` equals the pointer `film_id` | 36 of 36 (field present in 36) |
| `body.predictedRating` equals the pointer `predicted_rating` | 36 of 36 |
| `r2_key` contains the film id | 36 of 36 |

This is semantic (parsed-object) integrity. Raw byte parity and equality with the payload the Task submitted are not shown. Bodies and film ids are not recorded here.

## Source and manifest

Predicate for the nine terminal runs: `prediction_run` with `$.completedAt >= '2026-11-28T18:00:00'` and `$.status IN ('complete','partial')`; per run `SELECT` of the source head, revisions and pieces, and of the manifest row and pieces; no writer. The repository's own algorithms were applied to the pieces: source = JSON-parse the ordered pieces of the head revision and hash the canonical object (`readSource`); manifest = take the segments of `part_index` from the concatenated pieces, rebuild the answer with `films`, `profile` and `contract` in the envelope's key order and hash `JSON.stringify(answer)` (`readManifest`).

| Check | Result |
| --- | --- |
| Source: one revision per run; piece numbers contiguous from 0; piece count and UTF-8 bytes equal the revision row; text parses as JSON | 9 of 9 each |
| Source: canonical hash equals the revision `source_hash`, the head `source_hash` and the run document's `sourceHash` | 9 of 9 each |
| Manifest row present | 8 of 9 |
| Manifest: pieces contiguous, each length equals `part_index.pieces`, each `piece_digest` equals SHA-256 of its text, piece count equals the row | 8 of 8 each |
| Manifest: segments contiguous from 0 to the body length; film segments equal the `selected_ids` list | 8 of 8 each |
| Manifest: whole-payload `payload_digest` and `bytes` recomputed from the rebuilt answer | 8 of 8 each |
| Semantic binding: `manifest_hash` equals the answer's `manifestHash` and the run document's `manifestHash` | 8 of 8 each |

`manifestHash` is the semantic hash of the external contract; `payload_digest` is the integrity of the serialised answer; both agree here. The one run without a manifest row is `partial` with stop reason `api_error` and does have a source head. The code persists the manifest at start (`writeManifest` with `prep`, and on the Task's manifest request); whether that run ever reached a persisted manifest is not established by these reads, so the absence is **unknown**, not asserted as expected. Worker read paths check only what they read (a manifest part verifies its covering pieces, not the whole payload), and absence of `prediction_aux*` error logs is not used as proof here.

## Stage, recovery and natural runs

- At T4: `prediction_batch_stage` 1 row; outbox 935 `delivered`; 36 pointer rows since 18:58Z; run `6bb6a77d` `running`; no `prediction_run` document created after 21:43:36Z.
- Journal read at about 23:25Z: no `enrichment*` or `prediction*` item of any form (start, skipped, blocked, terminal) after 2026-11-28T21:35:30Z. Telemetry from 22:22Z to 23:18Z showed one `prediction_ordering_reconcile` line and no `prediction_step_timing` line; absence of those lines alone is not taken as absence of attempts, and the Task registry was not read.
- Natural recovery of `6bb6a77d`, the drain of the stage row and the first start after the cohort remain **OPEN**; nothing was simulated or reset.

## Criteria after this revision

| Criterion | Status |
| --- | --- |
| Post-cutover Events and imported-record parity | PASS (84 of 84; 851 of 851), unchanged |
| Older journal-only identities | 71 progress items observed outside the outbox form; 127 plain terminal and 15 blocked-scheduled identities unresolved pending the AIR-554 capture or frozen inventory; no defect claimed |
| Pointer digest equals canonical body digest, film id and rating | PASS, 36 of 36 |
| Raw body bytes, equality with the submitted payload | OPEN |
| Source canonical hash and manifest whole-payload digest, piece and segment integrity | PASS for the nine runs (8 manifests); absence of the manifest of the `partial` run unknown |
| Natural recovery and stage drain | OPEN |
| Performance, quality, billing, actual lease headroom | OPEN |
| Retirement, frozen data, credential, private captures | Not started, owner-gated |

No acceptance is implied and no production data was changed.
