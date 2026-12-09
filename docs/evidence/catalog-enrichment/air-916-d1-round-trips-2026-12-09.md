# AIR-916: Catalog Enrichment D1 round trips (9 Dec 2026)

**Status:** offline implementation evidence (L0). No production read or write, no flag, Task, migration or manual tick. Everything below is FIXTURE data from `scripts/catalog-enrichment-harness.mjs` (the real drainer on the real migrated schema, sqlite3 stand-in, injected upstreams): it counts binding calls and statements, it is not provider or production latency, billed rows or CPU, and the stand-in answers instantly. Production comparison on natural slices after the ordinary deploy is a separate, later step and is not part of this document.

## Change

Two independent sources of saving, no new cache, state, schema or contract:

1. **Independently proven, monotonic, POSITIVE schema facts reused inside the AIR-688 operation scope (`env.gateReuse`), on the minimum-capability path only.**
   - Film/Person: the four-table inventory plus the proof `schema_contract.version >= FILM_PERSON_MIN_VERSION`. Reused only by `readRouteGate` (routing boundary) and `readWriterGate` (fenced writers) through the internal capability read. A gate answered from the reused fact reports `version:null` and `versionLowerBound`; it never claims an exact version. The public exact `readAuthority`, the reports, `readMarker` and every pin comparison (Search backfill and Localization repair `readPins`) never take this path and read the live version every time. Kept only when all four tables exist and the version is at or above the minimum; an absent, partial, unknown, failing or low-version answer keeps nothing.
   - Person: the complete object inventory (10 tables, 9 indexes and 45 triggers: 64 objects, exact `(type, name)` pairs), kept only when COMPLETE. `readPersonSchema` still reads the authority mode and generation, the schema version and the fence fresh on every call; the verdict (`ready`, `invalid`, `absent`, `unreadable`) is never kept, so no failed or negative answer and no stale pin is reused.
   - Still read fresh at every routing boundary and writer, not from the scope: marker mode/cutover/generation, fence, baseline, unit generation, receipts, provenance control and `measure_gate`. Every canonical batch still asserts the marker generation inside its own transaction; `dropGateReuse` clears the facts together with the gate; the TTL (`GATE_REUSE_TTL_MS`) bounds them.
2. **One-statement Person plan (`planPersonMutation`).** The revision, the stored row and the role-collision probe were sequential single SELECTs, run twice per Person unit (the pre-write plan and the deliberately fresh re-plan before the write). They are one SELECT with scalar subqueries now: the same facts from one snapshot, read fresh at both points, nothing kept between calls. The old existing-row branch never probed the role collision, so the removal is **two reads** for an absent or creating Person and **one read** for an existing one, not three.

No schema, flag, budget, concurrency, fairness, retry or unit-granularity change.

## Baseline

The branch base `b850dfe` is the merge-base with `main`. `main` has since moved (AIR-825 reverse verification, AIR-729 D4 gate-flip operator, AIR-787/788 inert visibility adapters, AIR-826), none of which touches the drain, the authority gate, receipts, the producers or the Person writers (`git diff b850dfe origin/main -- src` lists only admission-unified, Letterboxd verification, poster and taste-profile modules), so `b850dfe` is the equivalent baseline for this path. Both columns below were measured with the SAME harness file (binding accounting and semantic digest added in this PR), `gateReuse=true` on both (the drain default), same fixtures and seeds.

## Binding calls, before / after

Round trips = single SELECT + single DML + batch calls. Batch statements are listed because they are CAS assertions and writes inside a batch, not extra round trips.

| Fixture | Single SELECT | Single DML | Batch calls | Batch statements | Round trips | Units | Upstream requests |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `base 20 12` before | 7140 | 371 | 736 | 7476 | 8247 | 320 | 40 |
| `base 20 12` after | 5150 | 368 | 732 | 7472 | 6250 (-24.2%) | 320 | 40 |
| `base 60 40` large cast before | 50289 | 1307 | 5665 | 61182 | 57261 | 2640 | 173 |
| `base 60 40` after | 32790 | 1312 | 5657 | 61171 | 39759 (-30.6%) | 2640 | 178 |
| `mixed 24 24` before | 17473 | 941 | 1773 | 17901 | 20187 | 768 | 113 |
| `mixed 24 24` after | 12808 | 941 | 1773 | 17901 | 15522 (-23.1%) | 768 | 113 |
| `epg 12` before | 12962 | 666 | 1355 | 13526 | 14983 | n/a | n/a |
| `epg 12` after | 9452 | 666 | 1355 | 13526 | 11473 (-23.4%) | n/a | n/a |

All saving is single SELECTs; writes and batches are unchanged (differences of a few calls come from the changed run boundaries below). Statements as the drain meters them (single plus batch): `base 20 12` 14967 -> 12975 (-13.3%), `base 60 40` 112663 -> 95173 (-15.5%), `mixed 24 24` 36250 -> 31585 (-12.9%).

### Attribution by source (`base 20 12`, single SELECT calls 7140 -> 5150, -1990)

| Source | Calls removed |
| --- | --- |
| One-statement Person plan: revision (-520), stored row (-520), role-collision probe (-520), merged read (+520) | -1040 |
| Film/Person routing inventory (-317) and contract version (-317) | -634 |
| Person object inventory (-277) | -277 |
| Fewer runs (3 instead of 4: fewer per-run control, lease and schema reads) | -39 |

## Semantic parity

`--semantic` prints a normalized digest of the end state of every world (Film, external ids, metadata, localization sources, credits and credit records, Persons and records and keys and claims, revisions, receipts, enrichment state, unit history, provenance control), with time, lease, attempt and request-id/content-digest/film_json columns removed (those embed the harness's observation clock, which advances per call), compared row by row otherwise.

| Fixture | Result |
| --- | --- |
| `base 20 12`, `mixed 24 24`, `epg 12` (all worlds) | digest identical before and after |
| `base 60 40` | identical in every table but one: `catalog_enrichment_state` differs in exactly 5 of 300 rows, and only in the `failures` counter of the pre-existing repairable `incomplete_core_coverage` Film parts |

The five extra `failures` are the five extra Film visits and five extra upstream requests (122 vs 118 Films, 178 vs 173 requests): the cheaper units reach the per-run budget later, the run boundaries move (`base 20 12`: 3 runs instead of 4), and the simulated clock lets one more backoff retry of those same repairable parts fire before the queue goes idle. It is a retry-count difference of a fixture-designed repairable failure, not different content, history or receipts. A natural production comparison remains separate.

Work mix covered: first admission with credits (`base`), a realistic large cast (`base 60 40`), mixed live and history classes (`mixed`), a progressing EPG publication (`epg`). Settled/noop/retry replay and the `measure_gate` `off` and `require` modes are proven by the existing receipted-unit suites re-run under the scope (`catalog-enrichment-units-scoped.mjs`, and `film-enrichment-d3-measured-writer-scoped.mjs` added here), not by the harness.

## Examined and deliberately left

Three receipt SELECTs per unit remain, each guarding a different case: `readOperationHistory` (the keyed history fingerprint the reservation asserts), `readReceipt` before the reservation, and the lost-response readback in `finishAttempt`. Dropping the pre-reservation read on the keyed path would change which error a lost reservation reports (`operation_key_moved` vs `operation_key_in_flight`, by which unique index the insert hits first); dropping the readback would trust a writer's own result in place of the committed receipt. The Film snapshot reread inside the writer is the TOCTOU re-plan before the CAS-asserted batch. None is changed. The -20-30% hypothesis is not a gate and is not claimed; the measured round-trip reduction is a fixture figure.

## Proof

- `tests/film-person-gate-reuse.mjs` sections 11-14: the capability path costs one statement after a positive answer, a gate from the reused fact claims no exact version, the exact `readAuthority` costs the full three statements in a warm scope and observes a contract version advanced inside the TTL, a marker moved to `held` is seen at the next routing read, TTL and drop re-read the facts, a low version is not kept; the real chain's Person probe is READY and reuses only the inventory; absent, partial (a trigger missing) and unreadable answers keep nothing; a moved Person marker generation, a low version and a missing fence are seen at once on a warm scope; the one-statement Person plan keeps its absent, create and role-collision answers.
- `tests/catalog-enrichment-units-scoped.mjs` (Person, credits, facts, replay, noop, settled, lost response, concurrent writers, a closed route) and the new `tests/film-enrichment-d3-measured-writer-scoped.mjs` (both `measure_gate` modes, provenance mode and revision moves between reads and commit, exact settle, retry) re-run the existing suites with the scope on every env; the consumers that pin state (`film-search-backfill`, `film-localization-repair` `readPins`) call the exact `readAuthority`, which is never served from the scope.
