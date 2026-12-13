# Universal Film enrichment objects: schema apply plan (D5c, AIR-813)

> **Current delivery policy (13 Dec 2026):** this runbook records the historical operation and its approval sequence. Do not reuse its generic pre-merge apply-GO requirement for new migrations. Follow the [current global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068): an owner-assigned, technically ready migration is delivered without a separate merge GO; the exact apply GO is required before execution. Historical pins, actual approvals and domain-specific operational holdpoints remain unchanged.

**Status:** **applied on 8 Dec 2026** ([AIR-813](https://trello.com/c/ZxwBAs6T);
[evidence](../evidence/d1-migration/air-813-0071-apply-2026-12-08.md)); this page is the plan the
operation followed, kept as the reference of the window. Exact owner L3 GO for this package:
[2026-12-08](https://github.com/vladimino/iptv-watchlist/pull/1372#issuecomment-7518798561),
admitted and delivered per the handoff linked there. The numbered file
`migrations/0071_catalog_enrichment_universal.sql` (provisional number for predecessor v70;
[AIR-811](https://trello.com/c/YO3xROQK) D5a carrier;
[ADR 0244](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md)
decisions 4, 8 and 9) carries the reviewed D5a DDL statements; the staged copy has moved into it
and no longer exists. This page is the exact package reviewed by the responsible stream and admitted by the owner
(confirming or re-pinning the provisional number); until admission, merge and verified post-merge
delivery nothing in it applies, sets `universal_enabled`, creates the catch-up row, changes a flag
or a Task, or forces a producer run. The executor applies once after verified delivery, with a
fresh preflight. D6 (setting the flag and running the bounded catch-up, AIR-814) is a separate
operation after this apply and is not part of this card. The schema contract is
[d1-schema.md](../reference/data/d1-schema.md#universal-film-enrichment-objects-air-811-carrier-numbered-migration-0071-applied-2026-12-08-inert).

## The numbered file, derived mechanically

The provisional predecessor is v70 in the repository chain (migration 0070, the Events history
import package of AIR-794, merged to `main` after this candidate was first prepared as 0070 and
renumbered behind it; live application state is re-read at admission — see the dated
[evidence](../evidence/d1-migration/air-813-universal-candidate-2026-12-08.md) for the basis and
its limits), so the worked package reads 70 to 71. **71 is provisional, not reserved**: at
admission the Controller re-reads the live predecessor and the queue; if it is still v70 in the
chain the number stands,
otherwise guard, bump, reference and pins are recomputed and re-reviewed before merge. The
derivation never changes a DDL byte of the carrier, with one predecessor adaptation the card
mandates:

1. a predecessor guard: one `schema_contract` row, `version` exactly the predecessor, the
   `schema_contract_no_downgrade` trigger present, the eight tables the rebuild touches present
   (`film`, `person`, `enrichment_signal`, `catalog_enrichment_control`,
   `catalog_enrichment_scope`, `catalog_enrichment_member`, `catalog_enrichment_state`,
   `person_enrichment_state`), the `catalog_enrichment_scope_disabled` trigger present, none of
   `universal_enabled`, `catalog_enrichment_catchup`, `catalog_enrichment_film_present`,
   `enrichment_signal_copy` or a `present` inbox row present (a refusal inserts the forbidden
   `id 0` contract row and aborts the file);
2. the staged carrier's 13 DDL statements **verbatim** — the inbox rebuild, the flag column, the
   empty catch-up control, the Film-insert carrier and the flag-gated replacement of the
   scope-disabled trigger — with the single adaptation: the rebuilt kind CHECK is the **union**
   with the Person kinds `person_admitted` and `person_changed` that 0065 added after the carrier
   was written, so the Person inbox and its five emitters survive unchanged;
3. the house version tail: `CREATE TRIGGER IF NOT EXISTS schema_contract_no_downgrade …` (already
   present, so a no-op re-assertion) and `UPDATE schema_contract SET version = <next> … WHERE id = 1
   AND version = <predecessor>`, with a note naming AIR-813 and the predecessor it followed.

`tests/catalog-enrichment-universal-apply-candidate.mjs` proves the actual numbered file on
scratch SQLite over the real chain prefix to v70 with populated Film+Person fixtures, and
`tests/d1-migration-window-v70.mjs` proves the operator window below. If the predecessor has moved
at admission, the same derivation is re-run with the assigned predecessor; the DDL part does not
change beyond the same union rule applied to whatever kinds the then-actual predecessor carries.

| Piece | Value at preparation |
| --- | --- |
| Numbered file (provisional) | `migrations/0071_catalog_enrichment_universal.sql`, 8,063 bytes, SHA-256 `44cf15968ffcf71a6f40ea11ac2fd96cc75ffdf7afe0b06505ecceddf5fe96d1`, Git blob `6943ddea8d45f34855cfdfffd8fa2484ac7e36b4` (the operator sends its 16 extracted statements as one atomic batch). |
| Candidate form | predecessor guard (70) + carrier DDL verbatim (13 statements, kind CHECK unioned with the 0065 Person kinds) + trigger re-assertion + bump to 71; 16 statements in one atomic batch |
| Number / predecessor at admission | confirmed or re-pinned by the responsible stream against the actual chain and assigned by the owner at admission; never inferred from this page alone |
| Operator / reference | the existing `scripts/d1-migration-window-production.mjs` with its seventh manifest selected by `--window v70` (base-version window name, pinned file + generated reference `scripts/d1-migration-window-v70-reference.json`, bookmark, fresh reread, atomic batch, readback, stop on unknown), following the v68 pattern scoped to the Catalog Enrichment facts. The v38–v54, v56, v58, v67, v68 and v69 manifests are not rewritten. |
| Target | production D1 `iptv`; the UUID and serving Worker version are re-observed at preflight and must equal the GO (historical snapshots in dated evidence are not preflight evidence) |

## Admission steps (Controller, before any apply)

1. Re-read live schema and the repository chain; confirm the actual predecessor and that no earlier
   unapplied numbered migration exists (the [global D1 schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068)).
2. Confirm the provisional number 0071 against the actual queue, or re-pin the whole package to the
   assigned number/predecessor (regenerate the guard, bump, reference and pins; the DDL does not
   change beyond the union rule above). The staged carrier has already moved into the numbered
   file in this package.
3. The operator window (`--window v70`), its generated reference and the candidate/operator tests
   are prepared in this package; at admission, re-verify them against the confirmed
   predecessor/number, the registry
   ([migrations/README.md](../../migrations/README.md)) and the schema contract section.
4. Independent exact-HEAD review and CI; record the exact owner L3 GO **before** the numbered file
   merges, binding the exact target, the migration file, the operator/reference/manifest pins and
   the approved preflight conditions below. The fresh actuals — the compatible serving version and
   the `--quiet-until` / `--serving-until` expiry instants with their attestations — are recorded
   **after** the post-merge delivery below, immediately before the one apply, within that same
   authorization: the deploy changes the serving version and preflight observations must be fresh
   at execution, so no second owner approval is needed solely because fresh observations/expiries
   replace stale ones while the approved pins, target, scope and predecessor are unchanged. Merge,
   then the required post-merge test/build and Deploy checks.
5. Re-run `--status`; its printed digests, `filesPinned` and target identity must equal the GO. A
   difference is a stop.
6. Apply once (below), read back, and record dated evidence. The apply proves schema presence
   only; `universal_enabled` stays off, the catch-up table stays empty, and D6 remains separate.

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v70 --status
```

```bash
node scripts/d1-migration-window-production.mjs --target iptv --window v70 --apply --through 71 --start 70 --confirm apply --manifest-sha256 <64 hex> --operator-sha256 <64 hex> --quiet-until <UTC ...Z> --serving-until <UTC ...Z>
```

`--status` of this window is strictly read-only (a `SELECT` per fact, zero writes) and of every
existing window stays unchanged by this preparation. `--apply` exists only with the exact pins and
future `--quiet-until` and `--serving-until` expiries of the admitted plan; a second `--apply`
after success is refused (`start_mismatch`), never re-applied. If admission re-pins the number, the
window name, through/start and digests are recomputed with it.

## Risk class and operational cost

**Elevated**: the apply rebuilds the shared inbox table in place (every row copied), adds a column
with a default, creates a new control table and installs a new live trigger on `film` inserts.
The trigger's only effect is one pending `present` inbox row per inserted Film; with the flag off
no consumer selects it (the deployed consumer reads `present` only under the flag, and an older
Worker selects a non-`admitted` signal only for a member-held Film, where it is at most a harmless
acknowledgement — ADR 0244 decision 9). The rebuild is the measured element: the offline proof
copies 20,000 populated inbox rows through the whole candidate on scratch SQLite (see the
[dated evidence](../evidence/d1-migration/air-813-universal-candidate-2026-12-08.md)); treat the
local timing as order-of-magnitude evidence only, and observe the live inbox row count at
preflight (`signalRows` in the status). The measured `rows_written` is an observation, not a
ceiling: the production account is Workers Paid and no Free-plan write budget applies. No
backfill, no catch-up row, no flag flip and no authority marker moves; the Person scope, its
emitters and every Person inbox row are preserved by construction (the union CHECK) and proven on
populated fixtures.

Affected writers are the Catalog Enrichment drain and emitters and every Film/Person writer that
feeds the inbox. There is no global quiescence ritual: the apply uses a Time Travel bookmark, a
fresh reread after it, a 60-second preflight freshness bound, the operator's own lease check, and
the GO's scoped `--quiet-until` attestation (no Catalog Enrichment consumption or signal emission
commits in the batch-plus-readback interval, judged by the preservation facts below). Per the
[owner decision A of 7 Dec 2026](https://github.com/vladimino/iptv-watchlist/pull/1310#issuecomment-7479981623)
the serving-side check is the ordinary one, reusing the ordinary preflight data: the deployment
record (100% compatible version) and the nonterminal Catalog Enrichment Workflow version_ids,
immediately before the apply; only on a real conflict does the apply stop and recheck after
natural completion. No all-old-HTTP exclusion proof, binary-equality study, telemetry window or
extra pause/fence is required; the residual recoverable old-execution behaviour until retirement
is accepted there. No pipeline is paused, no Task is created or altered and no run is forced to
manufacture a window.

## Preflight (every fact read again after the bookmark, immediately before the batch)

1. **Predecessor.** `schema_contract` is one row at the predecessor version and every object matches
   the pinned reference; the column, the catch-up table/trigger names and any `present` row are
   absent. The file's own guard re-checks the shape inside the batch.
2. **Lease.** The drain lease on the `catalog_enrichment` projection run is judged by its real
   expiry: a live lease is `enrichment_lease_held` (refused before the send; wait for natural
   completion and recheck). An expired lease row is not a writer. The lease id is never selected.
   A tick still marked `started` under an expired lease is reported (`ticksRunning`) but does not
   block: every drain effect is fenced by the live lease, so it writes nothing.
3. **Preservation snapshot.** The control row (state, generation, revision), the inbox digest
   excluding `present` rows, the scope digest and the state/member/Person-state counts are
   recorded from the first read and must be identical after the bookmark reread; an intervening
   consumption or emission is `intervening_write` (refused before the send) and the apply is
   re-planned at the next natural gap.
4. **Targeted quiet.** The GO's `--quiet-until` must cover the reread, the batch and the readback;
   the operator refuses an expired proof or an observation older than 60 s.
5. **Serving attestation.** Immediately before the apply — after the verified post-merge delivery,
   within the same GO authorization — the Controller observes through the
   ordinary deployment record that one compatible Worker version serves at 100% and that every
   nonterminal Catalog Enrichment Workflow instance runs a compatible version_id; that observation
   backs `--serving-until` and its actual values (version and expiries) are recorded in the
   acceptance evidence. The pre-merge GO does not freeze these fresh values. The operator itself cannot see the Worker fleet; it enforces only the
   attestation's freshness and refuses an expired or missing one (`serving_proof_expired`). No
   automatic change is made at either level, and no new control plane is introduced.
6. **Dormant boundary.** After the batch the readback must show `universal_enabled` off on the
   existing control row (or no control row), the catch-up table empty and every pre-existing inbox
   row preserved. No flag change is made by the operator or by the apply.
7. **Recovery point.** One Time Travel bookmark (`before71`) is read before the final reread and
   reported with the result. A restore is a separate owner decision, never automatic.

## One atomic batch, then the bounded readback

One batch of the numbered file's statements, zero retries. Then, with no retry and no restore on
any mismatch:

| Check | Expected |
| --- | --- |
| Version and contract | exactly one `schema_contract` row, version `N` |
| Chain | every object equals the pinned vN reference (the column present, the catch-up table and its two guards present, the carrier present, no scratch object) |
| Flag | `universal_enabled` = 0 on the control row (or no control row) |
| Catch-up | `catalog_enrichment_catchup` exists and holds 0 rows |
| Preservation | control state/generation/revision, inbox digest excluding `present` rows, scope digest and state/member/Person-state counts identical to the before-image |
| Person domain | the `person` scope row (if any) and every Person inbox/state row preserved; a Person insert afterwards still emits `person_admitted` (proven offline, not re-driven in production) |

## What stops, and what it means

| Reason | Meaning | Write state |
| --- | --- | --- |
| predecessor or chain mismatch, `intervening_write`, `start_mismatch`, pin/digest mismatch, `quiet_proof_expired`, `serving_proof_expired`, `preflight_stale`, `enrichment_lease_held`, partial schema | refused before the send | none |
| `statement_failed` | the batch was rejected and the readback equals the before-state | none (proven) |
| `write_uncertain` | the response was lost, the readback is unreadable or differs | unknown: stop; a new `--status` and an owner decision; **never** an automatic retry or restore |

## Rollback

Forward-only, and the pre-D6 state needs no rollback step: the flag is off, so clearing it is a
no-op and the scoped paths keep working; a code rollback to any D5a-capable version leaves pending
`present` rows waiting, and to an older version leaves them pending for member-less Films (a
member-held Film may be acknowledged without effect, which the D6 catch-up anti-join later
re-covers — ADR 0244 decision 9). Dropping the column, table or triggers would be a new numbered
migration with its own owner GO and is not planned. A Time Travel restore is an exceptional,
separate owner-approved decision: it would overwrite unrelated later writes and is never part of
this apply.

## What the GO must contain

Recorded **before** the numbered file merges, on the independently reviewed exact HEAD, with
concrete values and no placeholder. This preparation computes only the first rows; the rest are
produced by the numbering step and change with any later edit:

| Pin | Value |
| --- | --- |
| Numbered file SHA-256 / Git blob | `44cf15968ffcf71a6f40ea11ac2fd96cc75ffdf7afe0b06505ecceddf5fe96d1` / `6943ddea8d45f34855cfdfffd8fa2484ac7e36b4` |
| `--manifest-sha256` (file pin and v70 reference) | `14528d2a6850ddc6dad0556f74c2a043e87ce5ee634d4bbbbd2a2415078eacbf` |
| `--operator-sha256` (operator file) | `3178b83a1964bc1996c8d57be3aac7f7bf7ee85bf4c868813068177a77765ea1` |
| v70 reference file SHA-256 | `58c83ac42f689db8ac8db021d9131502ff0d610b7a5f00d6ec18d1025b212dc4` |

The GO also binds the target identity and states that no flag flip, catch-up row,
Task, Access, backfill or forced-run change is included. The fresh actuals are recorded after the
verified post-merge delivery, immediately before the one apply, within that same authorization:
the `--quiet-until` instant and the attestation behind it, the `--serving-until` instant backed by
the serving observation above (ordinary deployment record: one compatible Worker version at 100%;
every nonterminal Catalog Enrichment Workflow instance on a compatible version_id), and the actual
serving Worker version observed for it. They are not frozen by the pre-merge GO — the deploy
changes the version and the observations must be fresh at execution — and refreshing them needs
no second owner approval while the approved pins, target, scope and predecessor are unchanged.
The recorded values go into the acceptance evidence with the result JSON.

## Acceptance after the readback

Record the result JSON (bookmark, before-image, readback) and the pre-apply serving observation
in a dated evidence note, move the registry row and the schema contract section from provisional
to applied, and run the read-only status once more to see `already_at_target` and independently
re-read the inbox facts into the same evidence (flag still off, catch-up table still empty —
schema presence alone enables no consumer). Acceptance of D5c is exactly that readback; setting
`universal_enabled`, creating the catch-up row and running the pass is D6 (AIR-814), which is not
part of this card.

## Offline proof

`tests/catalog-enrichment-universal-apply-candidate.mjs`: the derivation carries the carrier DDL
verbatim (the kind CHECK unioned with the 0065 Person kinds); wrong predecessor (v69), missing
contract, taken column/table/trigger names, missing Person-state table or scope-disabled trigger,
second apply and a mid-file failure all refuse with the logical snapshot (`.dump`) unchanged; a
populated apply over Film and Person fixtures preserves every inbox row (all kinds, three states),
scope/member/state/Person-state rows and the control row, changes exactly the three expected
object definitions and adds exactly the four expected objects; after it, a Film insert emits
`present`, Person inserts emit through the rebuilt inbox, a Film emitter re-arms, and the
replaced scope-disabled trigger follows the flag; the measured rebuild cost at 20,000 inbox rows
is logged. The exact operator package is proven by `tests/d1-migration-window-v70.mjs` (pins and
reference regeneration equality, read-only status, populated apply with the drifted alternate,
refusal classifications, atomic/lost/readback failures, quiet and serving expiry, intervening and
unrelated writes); the consumer semantics themselves stay proven by
`tests/catalog-enrichment-universal.mjs`, adapted to the numbered file. Dated record:
[evidence](../evidence/d1-migration/air-813-universal-candidate-2026-12-08.md).
