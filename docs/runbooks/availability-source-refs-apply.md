# Availability typed source references: schema apply plan (E2, AIR-850)

**Status:** offline preparation only. **Not applied, no migration number assigned, no owner GO.**
The staged file `migrations/staged/availability-source-refs.sql` ([AIR-846](https://trello.com/c/W8bNBEmt),
E1a; [ADR 0248](../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md)
decisions 2, 9 and 12) stays outside the active chain, byte-identical to the reviewed E1a bytes.
This page is the exact candidate the schema delivery Controller numbers, pins and puts to the owner
when the queue admits it; until then nothing in it applies, activates a writer, changes a flag or a
Task, or forces a producer run. E3 (turning `AVAILABILITY_SOURCE_REFS` on) is a separate operation
after this apply, and AIR-849/E1c continues independently. The schema contract is
[d1-schema.md](../reference/data/d1-schema.md#availability-typed-source-references-air-846-e1a-staged-migration-inert-not-applied).

## The candidate, derived mechanically

At preparation the actual predecessor is v68 (migration 0068 applied 7 Dec 2026), so the worked
candidate below reads 68 to 69. **69 is not reserved**: the Controller assigns the next free number
by readiness of the exact packages, the predecessor is re-read live at numbering, and the guard,
bump and pins are recomputed. The derivation never changes a DDL byte:

1. a predecessor guard: one `schema_contract` row, `version` exactly the predecessor, the
   `schema_contract_no_downgrade` trigger present, both `published_epg_show` and
   `published_epg_stage_row` present, none of the five new columns and none of the four index names
   present (a refusal inserts the forbidden `id 0` contract row and aborts the file);
2. the staged file **verbatim**: its own structural guard, then five `ALTER TABLE … ADD COLUMN …
   TEXT` (nullable, no default) and the four partial indexes of ADR 0248 decision 9;
3. the house version tail: `CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade …` (already
   present, so a no-op re-assertion) and `UPDATE schema_contract SET version = <next> … WHERE id = 1
   AND version = <predecessor>`, with a note naming AIR-850 and the predecessor it followed.

`tests/availability-source-refs-apply-candidate.mjs` builds exactly this text from the staged file
and proves it on scratch SQLite over the real chain 0001 to 0068. At numbering, the same derivation
with the assigned predecessor replaces the test constants; the DDL part does not change.

| Piece | Value at preparation |
| --- | --- |
| Staged file | `migrations/staged/availability-source-refs.sql`, 4,806 bytes, SHA-256 `2a2977759fe0b8607decde8872e94d83fc0a2081ef739c85fe7fd3173bc62e00`, Git blob `3c3b8a4b71bb2f1888bd11d14b8585b8562a4aa9` |
| Candidate form | guard (predecessor 68) + staged file verbatim + trigger re-assertion + bump to 69; 13 statements in one atomic batch |
| Number / predecessor at apply | assigned by the schema delivery Controller at admission; never inferred from this page |
| Operator / reference | to be created at numbering: one new single-file window of the existing `scripts/d1-migration-window-production.mjs` following the v67 pattern (base-version window name, pinned file + generated reference, bookmark, fresh reread, atomic batch, readback, stop on unknown), plus its generated `scripts/d1-migration-window-v<base>-reference.json`. The v38–v54, v56, v58 and v67 manifests are not rewritten. |
| Target | production D1 `iptv`; the UUID and serving Worker version are re-observed at preflight and must equal the GO (historical snapshots in dated evidence are not preflight evidence) |

## Admission steps (Controller, before any apply)

1. Re-read live schema and the repository chain; confirm the actual predecessor and that no earlier
   unapplied numbered migration exists (the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068)).
2. Assign the next free number `N`; write `migrations/NNNN_availability_source_refs.sql` by the
   derivation above (header: schema vN, predecessor N−1, inert, deploy does not apply it, E3
   separate); move the staged file out (it leaves `staged/` in the same PR, its bytes preserved as
   the DDL inside the numbered file).
3. Extend the operator with the new window and generate its reference from the unchanged chain;
   update the candidate test to the assigned predecessor, the registry
   ([migrations/README.md](../../migrations/README.md)) and the schema contract section.
4. Independent exact-HEAD review and CI; record the exact owner L3 GO **before** the numbered file
   merges, naming the pins below, the `--quiet-until` instant and its attestation, and the serving
   Worker version. Merge, then the required post-merge test/build and Deploy checks.
5. Re-run `--status`; its printed digests, `filesPinned` and target identity must equal the GO. A
   difference is a stop.
6. Apply once (below), read back, and record dated evidence. The apply proves schema presence only;
   `AVAILABILITY_SOURCE_REFS` stays off and E3 remains separate.

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v<N-1> --status
```

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v<N-1> --apply --through N --start N-1 --confirm apply --manifest-sha256 <64 hex> --operator-sha256 <64 hex> --quiet-until <UTC ...Z>
```

These commands are a template until step 3 exists; `--status` of every existing window stays
read-only and unchanged by this preparation.

## Risk class and operational cost

**Compatible additive**, with one measured element. Five nullable columns without defaults change no
row and no query text; three of the four indexes match no pre-existing row (`canonical_film_id` and
both typed references are NULL on every retained row). The exception is
`published_epg_show_reference_less`: its predicate matches **every** pre-existing show row, so its
build scans the retained shows once. The offline measurement (60,000 populated show rows, scratch
SQLite; see the [dated evidence](../evidence/d1-migration/air-850-availability-source-refs-candidate-2026-12-07.md))
attributes the whole candidate apply and each statement. Treat the local timings as
order-of-magnitude evidence only: every predicate is evaluated over the retained rows (only
`reference_less` has existing entries), and D1 latency is not proven by a local linear extrapolation.
At preflight the operator records bounded counts (`published_epg_show`, `published_epg_stage_row`);
if the live count implies a build beyond a practical operator window, the Controller stops and
reassesses with the owner. The measured `rows_written` is an observation, not a ceiling: the
production account is Workers Paid and no Free-plan write budget applies. No table is rebuilt, no
row is rewritten or backfilled, no trigger on live data is added (the re-asserted downgrade trigger
already exists), and no authority marker moves.

Affected writers are the EPG publisher and Discovery (assign, replay and, after E3, the binder);
the schema apply touches only `published_epg_show`, `published_epg_stage_row` and the contract row.
There is no global quiescence ritual: the apply uses a Time Travel bookmark, a fresh reread after
it, a 60-second preflight freshness bound and the GO's scoped `--quiet-until` attestation (no EPG
publish commit or Discovery assignment in the batch-plus-readback interval, judged by the retained
preservation facts below). A natural run finishing is waited for; no pipeline is paused, no Task is
created or altered and no run is forced to manufacture a window.

## Preflight (every fact read again after the bookmark, immediately before the batch)

1. **Predecessor.** `schema_contract` is one row at the predecessor version and every object matches
   the pinned reference; the five columns and four index names are absent. The file's own guard
   re-checks the shape inside the batch.
2. **Counts.** Bounded `COUNT(*)` on `published_epg_show` and `published_epg_stage_row`, recorded in
   the result; the reference-less build expectation scales from the offline measurement.
3. **Preservation snapshot.** The `published_epg_authority` row (pointer and generation), the stage
   count and the show/stage counts are recorded from the first read and must be identical after the
   bookmark reread; an intervening publish or assignment is `intervening_write` (refused before the
   send) and the apply is re-planned at the next natural gap. An interrupted stage by itself does
   not block correctness: E1a proves a stage begun before the schema publishes reference-less after
   it, never mixed.
4. **Targeted quiet.** The GO's `--quiet-until` must cover the reread, the batch and the readback;
   the operator refuses an expired proof or an observation older than 60 s.
5. **Dormant boundary.** Immediately before the batch, read the serving Worker's effective
   `AVAILABILITY_SOURCE_REFS` through the existing safe flag observation: it must be `off`. If it
   is `on` or unknown, refuse (`flag_not_off`) — with the columns absent, the additive apply alone
   would otherwise enable the E1a/E1b writers. No automatic flag change is made; the numbered
   operator/Controller consumes this existing observation and records it in the acceptance
   evidence. No new control plane.
6. **Recovery point.** One Time Travel bookmark (`before<N>`) is read before the final reread and
   reported with the result. A restore is a separate owner decision, never automatic.

## One atomic batch, then the bounded readback

One batch of the numbered file's statements, zero retries. Then, with no retry and no restore on
any mismatch:

| Check | Expected |
| --- | --- |
| Version and contract | exactly one `schema_contract` row, version `N` |
| Chain | every object equals the pinned vN reference (the five columns present, the four indexes present, no scratch object) |
| Columns | `published_epg_show`: `source_lid`, `source_tmdb`, `canonical_film_id` nullable `TEXT`, no default; `published_epg_stage_row`: `source_lid`, `source_tmdb` nullable `TEXT`, no default, no `canonical_film_id` |
| Indexes | the four exact partial definitions of ADR 0248 decision 9 |
| Preservation | authority pointer/generation, stage count and show/stage counts identical to the before-image |
| References | every pre-existing row NULL in every new column; with the setting still off, zero non-NULL references in both tables |
| Probe | `SOURCE_REFS_PROBE_SQL` counts both tables carrying the columns (2), the E1a/E1b inert-state probe |

## What stops, and what it means

| Reason | Meaning | Write state |
| --- | --- | --- |
| predecessor or chain mismatch, `intervening_write`, `start_mismatch`, pin/digest mismatch, `quiet_proof_expired`, `preflight_stale`, `flag_not_off`, partial schema | refused before the send | none |
| `statement_failed` | the batch was rejected and the readback equals the before-state | none (proven) |
| `write_uncertain` | the response was lost, the readback is unreadable or differs | unknown: stop; a new `--status` and an owner decision; **never** an automatic retry or restore |

## Rollback

Forward-only. A code rollback leaves the additive columns and indexes unread (old workers are
unaffected: their column lists and query texts keep working, proven offline), and the setting stays
off so no writer writes references. Dropping the columns or indexes would be a new numbered
migration with its own owner GO and is not planned. A Time Travel restore is an exceptional,
separate owner-approved decision: it would overwrite unrelated later writes and is never part of
this apply.

## What the GO must contain

Recorded **before** the numbered file merges, on the independently reviewed exact HEAD, with
concrete values and no placeholder. This preparation computes only the first row; the rest are
produced by the numbering step and change with any later edit:

| Pin | Value |
| --- | --- |
| Staged file SHA-256 / Git blob (preparation) | `2a2977759fe0b8607decde8872e94d83fc0a2081ef739c85fe7fd3173bc62e00` / `3c3b8a4b71bb2f1888bd11d14b8585b8562a4aa9` |
| Numbered file SHA-256 / Git blob | computed at numbering |
| `--manifest-sha256` (file pin and reference) | computed at numbering |
| `--operator-sha256` (operator file) | computed at numbering |
| Reference file SHA-256 | computed at numbering |

The GO also names the `--quiet-until` instant and the attestation behind it, the target identity
and serving Worker version observed for it (including that version's effective
`AVAILABILITY_SOURCE_REFS` reading `off`), and states that no flag, Task, Access, backfill or
forced-run change is included.

## Acceptance after the readback

Record the result JSON (bookmark, before-image, readback) and the pre-apply flag-off observation
in a dated evidence note, move the
registry row and the schema contract section from staged to applied, and run the read-only status
once more to see `already_at_target`. Acceptance of E2 is exactly that readback; the generation
current at the apply stays reference-less and reads `incomplete` until the first post-activation
publication (E3), which is not part of this card.

## Offline proof

`tests/availability-source-refs-apply-candidate.mjs`: the derivation carries the staged DDL
verbatim; wrong predecessor (v67), missing contract, taken column/index, missing table, second
apply and a mid-file failure all refuse with the logical snapshot (`.dump`) unchanged; a populated apply preserves
every row and column with all new references NULL; the four indexes seek and the generation driver
is unchanged; the candidate build cost at 60,000 rows is measured and logged; the publisher and
Discovery member assignment on the candidate schema write the same legacy rows with the setting off
and the E1a references with it on; the bounded readback above returns the applied values. The
candidate's publisher/Discovery fixtures are E1a compatibility fixtures and do not prove E1b
on-path binding semantics; `tests/availability-source-refs.mjs` and the AIR-848 binder tests stay
the authority for writer semantics, and this candidate changes no writer byte. Dated record:
[evidence](../evidence/d1-migration/air-850-availability-source-refs-candidate-2026-12-07.md).
