# Letterboxd resource-class cooldown carrier, migration 0083: delivered for review, not applied (AIR-951)

**Status:** the Product Owner assigned the number 0083 on 16 Dec 2026 ([assignment](https://github.com/vladimino/iptv-watchlist/pull/1662#issuecomment-7776531359)). This page is the plan for the exact apply; **nothing is applied and nothing is activated**. Number assignment, merge and deploy authorize no apply, and an apply authorizes no switch-on. The exact apply needs its own owner operation approval naming the digests below; the isolation switch (`resource_isolation`) stays `off` while the E1/E2 evidence of the [dated passive report](../evidence/letterboxd/air-951-resource-class-passive-report-2026-12-16.md) is insufficient. Re-read the live predecessor immediately before any apply, never from this page.

Executor: Claude Code. Controller: independently verifies the live L0 read and accepts the apply. **Apply work item:** a Trello search on 16 Dec 2026 finds no separate schema-apply card, so the precise existing equivalent is this AIR-951 card, whose staged scope 4 carries the delivery and acceptance. The independently closeable apply work item is to be created by the Controller (the board owner) as a card of its own, with the native prerequisite checklist holding exactly one bare card URL: the accepted 0082 apply card [AIR-720](https://trello.com/c/yO6f8omz) (the immediate predecessor of the shared chain; Events C2 completion is NOT a prerequisite). Responsible actors: Executor Claude Code prepares and runs the offline package; the Controller verifies the live predecessor, runs or accepts the exact apply and records evidence; the owner approves the exact apply operation. The Controller rechecks the live predecessor and other migration streams immediately before the eventual merge.

## What the carrier is

[`migrations/staged/upstream-cooldown-resource-class.sql`](../../migrations/staged/upstream-cooldown-resource-class.sql) ([ADR 0260](../adr/0260-letterboxd-resource-class-cooldown-with-a-conservative-general-guard.md)) rebuilds `upstream_cooldown` (SQLite cannot widen a CHECK) so the scope CHECK admits `letterboxd:diary` and `letterboxd:watchlist`, recreates `upstream_cooldown_monotonic` and `upstream_cooldown_no_delete`, and adds `upstream_coordination.resource_isolation` (`off|on`, default `off`). [`migrations/0083_upstream_cooldown_resource_class.sql`](../../migrations/0083_upstream_cooldown_resource_class.sql) admits it:

1. a guard that inserts a `schema_contract` row with id 0 (rejected by the id check) unless the contract is exactly one row at version 82 with the no-downgrade trigger, the stored definitions of `upstream_cooldown`, both triggers and `upstream_coordination` equal the legacy text (whitespace folded), exactly four objects belong to `upstream_cooldown` and one to `upstream_coordination`, no `upstream_cooldown_next` exists and no trigger, view or index on another table refers to either table, no other object whose definition contains `REFERENCES` followed anywhere by `upstream_co` exists (a deliberately conservative text predicate: quoting, brackets, backticks, line breaks and case do not matter; `pragma_foreign_key_list` is not used because the Workers/D1 runtime refuses it with SQLITE_AUTH). Any other state stops before an object changes;
2. the staged statements with comments removed, byte for byte (`tests/upstream-cooldown-resource-class-package.mjs` compares them);
3. the bump to version 83 with `WHERE id = 1 AND version = 82`.

Applying it creates no class row, leaves every legacy scope row (`tmdb`, `letterboxd`, `wikidata`) with its provenance and the coordination mode and revision untouched, and changes no behaviour while the switch is `off`. Risk class **Elevated** (a table rebuild plus one defaulted column; see the [nomination evidence](../evidence/d1-migration/air-951-resource-class-nomination-2026-12-16.md)).

## Pins and digests (0083)

| Item | Value |
| --- | --- |
| Numbered file SHA-256 | `7c3f032b1201f753bc8d083542c79d0768c85272b63d84e8e0dd9224dbfc99a5` (5739 bytes) |
| Git blob | `05b7742ce02e4b08f9daf4865c1f67adcf41ecb1` |
| Staged carrier SHA-256 / blob | `74ff41a6fd3b4f6dfcb15b8ecf5e30eb567e41176cb5470b880820feeb8f1aed` / `c72ca7cd8a2a51a95f173f3e68b16cfbf0c800ee` |
| Window | `--window v82`, reference `scripts/d1-migration-window-v82-reference.json` (`buildV82Reference()` from the real chain 0001..0083 on scratch SQLite) |
| Reference SHA-256 | `4713e83dcdd3dc1488d489ced6a8376392bb9d32647494fafeeba95e80634b64` |
| Manifest digest | `v82ManifestSha256()`: `b3c51082ad1b54ef8ab92cf5a79de4d0ad6f4c384742b0f7e9fb86ae027133b2` (the pinned file line plus the v82 reference digest) |
| Operator digest | SHA-256 of `scripts/d1-migration-window-production.mjs` (`operatorSha256()`), derived at the exact GO checkout |

Final pin derivation, after delivery and at the exact GO checkout (no credential, no network):

```
node -e "import('./scripts/d1-migration-window-production.mjs').then(o=>console.log(o.v82ManifestSha256(),o.operatorSha256()))"
```

## Preflight (live, read-only L0, by the Controller immediately before the GO)

The Controller L0 read of 16 Dec 2026 14:45:16.591 UTC (target D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`; 1 023 rows read, 0 rows written) found `schema_contract` id 1 at version 82, the legacy definitions of both tables, two retained general cooldown rows (`letterboxd` and `wikidata`) and the coordination row in `enforce`, revision 2. It is evidence for the nomination, not authority for the apply: before the GO the Controller repeats the read and requires the same shape (version 82, one contract row, legacy DDL, no `upstream_cooldown_next`, no extra dependent object) and records the actual cooldown rows and coordination revision as the before-image. An unreadable fact is a blocker, not an assumption. Preferably there is no active Letterboxd Sync slot in flight; this is not needed for correctness because the batch is one transaction.

## Command

`--status` writes nothing. `--apply` waits for the separate owner GO that names the digests.

```
node scripts/d1-migration-window-production.mjs --target iptv --window v82 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v82 --apply --through 83 --start 82 --confirm apply --manifest-sha256 <v82 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch, no retry, no restore, no downgrade. The finite operation is: an initial bookmark read, the plan read, the guarded fresh pre-batch read together with a fresh pre-batch bookmark (`before83`, the D1 Time Travel restore point), the single batch, the readback and a best-effort post-batch bookmark. Nothing else is read or written, and nothing is repeated.

## Readback plan

1. **Before** (the fresh pre-batch image, the receipt's `beforeImage`, bounded by the scope CHECK to at most five rows): schema version 82, one contract row, a verified chain (the full predecessor fingerprint of every object, so a changed or extra index, trigger or view and a same-named changed trigger are `partial_schema` or `predecessor_unverified`), every cooldown row with provenance and the coordination row (`mode`, `revision`). Any unreadable required fact refuses the apply.
2. **After, structural landing:** exact version 83, one contract row and a verified chain. That alone is `landed`. A verified version 82 with a legacy table and no column is `not_landed`. Only a schema landing that is not positively observed (an unreadable schema, contract or chain, or a partial image) is `write_uncertain`.
3. **After, carrier data and preservation (committed and NOT accepted when they fail, never retried):** the table is widened, `resource_isolation` exists and reads `off`, no class row exists, every legacy scope row remains with an `until_at` that is not lower (this is the real writer invariant of `src/upstream-cooldown.js` UPSERT_TAIL: a higher `until_at` is a legal extension; at an equal `until_at` `reason`, `retry_after_s` and `set_by` are identical while `updated_at` may advance, as an equal or shorter incoming deadline does; `updated_at` never regresses; no quiet fence is needed), and coordination `mode` and `revision` are unchanged. A violation is `landed_invariant_failed` with the positive structural facts and a specific problem: `carrier_unreadable`, `table_not_widened`, `isolation_column_missing`, `isolation_not_off`, `class_rows_present`, `cooldown_row_lost`, `cooldown_shortened`, `cooldown_provenance_changed`, `cooldown_timestamp_regressed`, `cooldown_malformed` or `coordination_drift`.
4. **Ambiguous landing stop rules:** a lost response, a transport error or an unreadable readback is never read as not landed. The operator makes no second batch. A `write_uncertain` or `landed_invariant_failed` outcome stops the stream: the Controller reads `--status` only, compares it with the before-image and the bookmark, and the owner decides any recovery; the operator never reapplies, restores or forces.

## Recovery

Code rollback does not drop the schema and is not recovery. The carrier is additive in effect while the switch is `off`: the deployed code treats an absent column as off and reads class keys only if they exist. A failed apply is atomic (the batch is one transaction and the guard refuses wrong predecessors); a post-landing invariant failure is handled by the owner through the recorded `before83` bookmark and the before-image, as an owner-approved L3 restore plan, never by an automatic reversal. Switch-on and its own rollback are unchanged ([letterboxd-sync.md](letterboxd-sync.md)).

## Offline proof

`tests/upstream-cooldown-resource-class-package.mjs` (byte derivation, a populated v82 apply with three legacy rows and the control row kept byte for byte, a whitespace-variant predecessor accepted, fourteen fail-closed predecessor cases including changed or extra dependent objects, six populated foreign-key spellings (quoted, multiline, backtick, bracket, upper-case table-level, control table) with `ON DELETE CASCADE` whose child rows must survive, an injected failure after the rebuild that leaves the schema unchanged), `tests/d1-migration-window-v82.mjs` (pins and reference, status, one apply, refusals before any write, partial and changed objects refused whole, atomicity, a lost response that still landed, a concurrent legal extension and the real `writeLetterboxd` equal/shorter-deadline upsert before and after the batch accepted, a timestamp regression and malformed facts refused, control drift committed and not accepted, the classifier on real reads), `tests/upstream-cooldown-resource-class.mjs` and `tests/letterboxd-sync-resource-class.mjs`. From the repository root:

```
node tests/upstream-cooldown-resource-class-package.mjs
node tests/d1-migration-window-v82.mjs
```

## Boundaries

Offline delivery only: no production read or write by the Executor, no provider call. No flag, mode, Task, Access or R2 change is part of this carrier; the isolation switch stays `off`.
