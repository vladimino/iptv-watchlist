# Availability typed source references: schema apply plan (E2, AIR-850)

> **Current delivery policy (13 Dec 2026):** this runbook records the historical operation and its approval sequence. Do not reuse its generic pre-merge apply-GO requirement for new migrations. Follow the [current global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068): an owner-assigned, technically ready migration is delivered without a separate merge GO; the exact apply GO is required before execution. Historical pins, actual approvals and domain-specific operational holdpoints remain unchanged.

**Status:** **applied on 8 Dec 2026** ([AIR-850](https://trello.com/c/s1l6mDEw); [evidence](../evidence/d1-migration/air-850-0069-apply-2026-12-08.md)); this page is the plan the operation followed, kept as the reference of the window. Owner conditional L3 GO for this exact package:
[2026-12-07](https://github.com/vladimino/iptv-watchlist/pull/1336#issuecomment-7491334577),
reconfirmed 2026-12-08 with the Discovery completion condition observed satisfied:
[reconfirmation](https://github.com/vladimino/iptv-watchlist/pull/1336#issuecomment-7511203587).
The numbered file `migrations/0069_availability_source_refs.sql` (provisional number for predecessor
v68; [AIR-846](https://trello.com/c/W8bNBEmt), E1a;
[ADR 0248](../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md)
decisions 2, 9 and 12) carries the reviewed E1a guard and DDL verbatim; the staged copy has moved
into it and no longer exists. This page is the exact package reviewed by the responsible stream and admitted by the owner
(confirming or re-pinning the provisional number); until admission, merge and verified post-merge
delivery nothing in it applies, activates a writer, changes a flag or a Task, or forces a
producer run. The executor applies once after verified delivery, with a fresh preflight. E3 (turning `AVAILABILITY_SOURCE_REFS` on) is a separate operation
after this apply, and AIR-849/E1c continues independently. The schema contract is
[d1-schema.md](../reference/data/d1-schema.md#availability-typed-source-references-air-846-e1a-numbered-migration-0069-applied-2026-12-08-inert).

## The numbered file, derived mechanically

The provisional predecessor is v68 (migration 0068 applied 7 Dec 2026), so the worked package reads
68 to 69. **69 is provisional, not reserved**: at admission the Controller re-reads the actual
predecessor; if it is still v68 the number stands, otherwise guard, bump, reference and pins are
recomputed and re-reviewed before merge. The derivation never changes a DDL byte:

1. a predecessor guard: one `schema_contract` row, `version` exactly the predecessor, the
   `schema_contract_no_downgrade` trigger present, both `published_epg_show` and
   `published_epg_stage_row` present, none of the five new columns and none of the four index names
   present (a refusal inserts the forbidden `id 0` contract row and aborts the file);
2. the staged file's structural guard and DDL **verbatim** (its header comments are replaced by the
   numbered header): five `ALTER TABLE … ADD COLUMN … TEXT` (nullable, no default) and the four
   partial indexes of ADR 0248 decision 9;
3. the house version tail: `CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade …` (already
   present, so a no-op re-assertion) and `UPDATE schema_contract SET version = <next> … WHERE id = 1
   AND version = <predecessor>`, with a note naming AIR-850 and the predecessor it followed.

`tests/availability-source-refs-apply-candidate.mjs` proves the actual numbered file on scratch
SQLite over the real chain prefix to v68, and `tests/d1-migration-window-v68.mjs` proves the
operator window below. If the predecessor has moved at admission, the same derivation is re-run
with the assigned predecessor; the DDL part does not change.

| Piece | Value at preparation |
| --- | --- |
| Numbered file (provisional) | `migrations/0069_availability_source_refs.sql`, 5,157 bytes, SHA-256 `15ed953917dd434d8c0fde958ae361b8eca55d990ab19b0a2199af1c533e50f0`, Git blob `537b9559dbfbd0c8e9491b78c60151e3c931b69d` (the operator sends its 13 extracted statements as one atomic batch). The staged E1a bytes it carries were SHA-256 `2a2977759fe0b8607decde8872e94d83fc0a2081ef739c85fe7fd3173bc62e00`, Git blob `3c3b8a4b71bb2f1888bd11d14b8585b8562a4aa9`. |
| Candidate form | predecessor guard (68) + staged structural guard and DDL verbatim + trigger re-assertion + bump to 69; 13 statements in one atomic batch |
| Number / predecessor at admission | confirmed or re-pinned by the responsible stream against the actual chain and assigned by the owner at admission; never inferred from this page alone |
| Operator / reference | the existing `scripts/d1-migration-window-production.mjs` with its fifth manifest selected by `--window v68` (base-version window name, pinned file + generated reference `scripts/d1-migration-window-v68-reference.json`, bookmark, fresh reread, atomic batch, readback, stop on unknown), following the v67 pattern scoped to the Availability facts. The v38–v54, v56, v58 and v67 manifests are not rewritten. |
| Target | production D1 `iptv`; the UUID and serving Worker version are re-observed at preflight and must equal the GO (historical snapshots in dated evidence are not preflight evidence) |

## Admission steps (Controller, before any apply)

1. Re-read live schema and the repository chain; confirm the actual predecessor and that no earlier
   unapplied numbered migration exists (the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068)).
2. Confirm the provisional number 0069 against the actual queue, or re-pin the whole package to the
   assigned number/predecessor (regenerate the guard, bump, reference and pins; the DDL does not
   change). The staged file has already moved into the numbered file in this package.
3. The operator window (`--window v68`), its generated reference and the candidate/operator tests
   are prepared in this package; at admission, re-verify them against the confirmed
   predecessor/number, the registry
   ([migrations/README.md](../../migrations/README.md)) and the schema contract section.
4. Independent exact-HEAD review and CI; record the exact owner L3 GO **before** the numbered file
   merges, naming the pins below, the `--quiet-until` instant and its attestation, the
   `--flag-off-until` instant and the serving Worker version with its effective
   `AVAILABILITY_SOURCE_REFS=off` observation. Merge, then the required post-merge test/build and
   Deploy checks.
5. Re-run `--status`; its printed digests, `filesPinned` and target identity must equal the GO. A
   difference is a stop.
6. Apply once (below), read back, and record dated evidence. The apply proves schema presence only;
   `AVAILABILITY_SOURCE_REFS` stays off and E3 remains separate.

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v68 --status
```

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v68 --apply --through 69 --start 68 --confirm apply --manifest-sha256 <64 hex> --operator-sha256 <64 hex> --quiet-until <UTC ...Z> --flag-off-until <UTC ...Z>
```

`--status` of this window is strictly read-only (a `SELECT` per fact, zero writes) and of every
existing window stays unchanged by this preparation. `--apply` exists only with the exact pins and
future `--quiet-until` and `--flag-off-until` expiries of the admitted plan; a second `--apply`
after success is refused (`start_mismatch`), never re-applied. If admission re-pins the number, the
window name, through/start and digests are recomputed with it.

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
   send) and the apply is re-planned at the next natural gap. Completed stages are retained
   history: the publisher marks a stage `published` and keeps it forever (production retains
   hundreds), so the total stage count is a preservation fact and never a blocker. Only an
   actually active claim blocks — a `loading`/`validated` stage whose claim has not expired (a
   NULL expiry proves nothing and counts as active): the operator refuses those
   (`publish_stage_present`, detail `activeStages=<n>`) and waits for natural completion or
   expiry instead of racing the commit. An expired interrupted stage does not block: E1a proves
   a stage begun before the schema publishes reference-less after it, never mixed, and resumes
   carry the same rule across this apply.
4. **Targeted quiet.** The GO's `--quiet-until` must cover the reread, the batch and the readback;
   the operator refuses an expired proof or an observation older than 60 s.
5. **Dormant boundary.** The Controller reads the serving Worker's effective
   `AVAILABILITY_SOURCE_REFS` through the existing safe flag observation immediately before the
   apply: it must read `off`. If it reads `on` or unknown, the GO must not be issued or confirmed
   (the Controller-side not-off condition) — with the columns absent, the additive apply alone
   would otherwise enable the E1a/E1b writers. The operator itself cannot see the Worker
   environment; it enforces only the attestation's freshness and refuses an expired or missing
   one (`flag_proof_expired`). No automatic flag change is made at either level, and no new
   control plane is introduced; the observation is recorded in the acceptance evidence.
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
| predecessor or chain mismatch, `intervening_write`, `start_mismatch`, pin/digest mismatch, `quiet_proof_expired`, `preflight_stale`, `flag_proof_expired`, `publish_stage_present`, `discovery_busy`, partial schema | refused before the send | none |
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
| Numbered file SHA-256 / Git blob | `15ed953917dd434d8c0fde958ae361b8eca55d990ab19b0a2199af1c533e50f0` / `537b9559dbfbd0c8e9491b78c60151e3c931b69d` |
| `--manifest-sha256` (file pin and v68 reference) | `f5fe3b2afffe1191c4e6a18570e96a75dacd236ea98a010cb398c1e1cf2486d9` |
| `--operator-sha256` (operator file) | `7ebaf921266fd63116001a2b3330de35bfe1b4b8afeebb74ebfefe5a98e7a033` |
| Operator digest at the executed apply (2026-12-08, historical) | `a3ab34a7908cb267453e1b719e575c6cb15064ce3b9fc17764a76a71ba56c24d` |
| v68 reference file SHA-256 | `4d63325dc9072a205e99b109c8454407d34f49ed79967a870d6cf0ac846ad3fd` |
| Staged E1a bytes carried (provenance) | `2a2977759fe0b8607decde8872e94d83fc0a2081ef739c85fe7fd3173bc62e00` / `3c3b8a4b71bb2f1888bd11d14b8585b8562a4aa9` |

The GO also names the `--quiet-until` instant and the attestation behind it, the
`--flag-off-until` instant backed by the flag observation below, the target identity
and serving Worker version observed for it (including that version's effective
`AVAILABILITY_SOURCE_REFS` reading `off`), and states that no flag, Task, Access, backfill or
forced-run change is included.

## Acceptance after the readback

Record the result JSON (bookmark, before-image, readback) and the pre-apply flag-off observation
in a dated evidence note, move the
registry row and the schema contract section from staged to applied, and run the read-only status
once more to see `already_at_target` and independently re-read the serving Worker's effective
`AVAILABILITY_SOURCE_REFS` into the same evidence (still `off` — schema presence alone enables no
writer; an `on` or unknown reading stops acceptance for an owner decision, with no automatic flag
change). Acceptance of E2 is exactly that readback plus this flag observation; the generation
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
the authority for writer semantics, and this candidate changes no writer byte. The exact operator
package is proven by `tests/d1-migration-window-v68.mjs` (pins and reference regeneration equality,
read-only status, populated apply with retained published stages and expired/live claims, refusal classifications, atomic/lost/readback failures, quiet
and flag-off expiry, intervening and unrelated writes); see also the
[numbered package evidence](../evidence/d1-migration/air-850-numbered-package-2026-12-07.md). Dated record:
[evidence](../evidence/d1-migration/air-850-availability-source-refs-candidate-2026-12-07.md).
