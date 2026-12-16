# Events write-admission carrier, migration 0082: applied 16 Dec 2026 (AIR-720 E1.2)

**Status:** the Product Owner assigned the number 0082 on 16 Dec 2026 ([assignment](https://github.com/vladimino/iptv-watchlist/pull/1630#issuecomment-7754109606)); the package was delivered (#1630) and **applied to production D1 `iptv` on 16 Dec 2026 at 07:43:58.828 UTC** under the owner L3 GO on AIR-720; see the [apply evidence](../evidence/d1-migration/air-720-0082-apply-2026-12-16.md). The apply, a merge and a deploy authorize no E4, C2 or other live operation, no repeat apply is authorized, and code rollback does not drop the objects. The rest of this page is the plan the apply followed.

Predecessor: a complete version 81. Migrations 0079, 0080 and 0081 are recorded as applied and independently accepted in [`migrations/README.md`](../../migrations/README.md) and their evidence; re-read the live predecessor immediately before any apply, never from this page.

## What the carrier is

[`migrations/staged/event-write-admission.sql`](../../migrations/staged/event-write-admission.sql) is the TEMPORARY, reversible write-admission control of the C2 window ([ADR 0240](../adr/0240-events-are-d1-owned-relational-facts.md) decision 8; [events-c2-switch.md](events-c2-switch.md) H-2a): one row `event_write_admission` (`closed` 0/1) and the in-flight registry `event_write_inflight`. It is not a third authority state and routing is untouched. [`migrations/0082_event_write_admission.sql`](../../migrations/0082_event_write_admission.sql) admits it without any product change:

1. a guard that inserts a `schema_contract` row with id 0 (rejected by the id check) unless the contract is exactly version 81, the no-downgrade trigger, `event_authority` and `event_record` exist and none of the four carrier objects exists, so a partial carrier is refused whole;
2. the staged statements with comments removed, byte for byte (`tests/d1-migration-window-v81.mjs` compares them);
3. the bump to version 82 with `WHERE id = 1 AND version = 81`.

Applying it opens admission: `closed` 0, reason `initial`, `changed_at` `1970-01-01T00:00:00.000Z`, zero registrations. It writes no Event row, does not touch the `event_authority` marker and changes no behaviour while open (the Worker probes the table per write). Closing it is a separate, guarded operator action of E4 and is not part of this apply.

## Pins and digests (0082)

| Item | Value |
| --- | --- |
| Numbered file SHA-256 | `7176d0224defc1ccde9d43b66509c76652cd98528efb5b5f6776469b6596efe1` |
| Git blob | `dfd1d71b85a5fe6fd6bd15338c5c06816e930521` |
| Window | `--window v81`, reference `scripts/d1-migration-window-v81-reference.json` (`buildV81Reference()` from the real chain 0001..0082 on scratch SQLite) |
| Manifest digest | `v81ManifestSha256()`: the pinned file lines plus the v81 reference digest |
| Operator digest | SHA-256 of `scripts/d1-migration-window-production.mjs` (`operatorSha256()`) |
| Switch operator pin | `scripts/events-authority-switch-production.mjs` `PINNED_FILES` now pins the numbered `migrations/0082_event_write_admission.sql` instead of the staged file, so its operator digest changes with this delivery; the staged bytes are covered through the byte-for-byte equality test |

Final pin derivation, after delivery and at the exact GO checkout (no credential, no network):

```
node -e "import('./scripts/d1-migration-window-production.mjs').then(o=>console.log(o.v81ManifestSha256(),o.operatorSha256()))"
node scripts/events-authority-switch-production.mjs --pins
```

## Command

`--status` writes nothing. `--apply` waits for the separate owner GO that names the digests.

```
node scripts/d1-migration-window-production.mjs --target iptv --window v81 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v81 --apply --through 82 --start 81 --confirm apply --manifest-sha256 <v81 manifest digest> --operator-sha256 <operator digest>
```

Target database name `iptv`, id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. One batch, no retry, no restore, no downgrade. The finite operation of the shared operator entry point is: an initial bookmark read, the plan read, the guarded fresh pre-batch read together with a fresh pre-batch bookmark (`before82`), the single batch, the readback, and a best-effort post-batch bookmark. Nothing else is read or written, and nothing is repeated.

## Readback plan

1. **Before** (the fresh pre-batch image, the receipt's `beforeImage`): schema version 81, one contract row, a verified chain, none of the four carrier objects, the `event_authority` marker (`mode`, `generation`, `switched_at`), and `COUNT(*)` of `event_record` and `event_stage`. Any unreadable required fact refuses the apply. A partial carrier is `partial_schema`.
2. **After, structural landing:** exact version 82, one contract row and a verified chain (the four objects match the v81 reference exactly, which fixes the table, CHECK and trigger text). That alone is `landed`. A verified version 81 with no carrier object is `not_landed`. Only a schema landing that is not positively observed (an unreadable schema, contract or chain, or a partial image) is `write_uncertain`.
3. **After, carrier data and preservation (committed and NOT accepted when they fail, never retried):** the acceptance condition stays open and empty: one admission row `id` 1 with `closed` 0, reason `initial` and the epoch `changed_at`, and an empty registry; the `event_authority` marker is unchanged; `event_record` and `event_stage` counts are unchanged. A violation is `landed_invariant_failed` with the positive structural facts and a specific problem: `carrier_unreadable`, `admission_unreadable`, `admission_not_open`, `admission_not_initial`, `registry_unreadable`, `registry_nonempty`, `marker_drift`, `event_rows_changed`, `event_count_unreadable` or `marker_unreadable`. None of these is called a legal write.
   - **A normal in-flight registration is not an unknown landing.** E1.2 intends no quiescence: the deployed `withLegacyEventWrite` registers genuine legacy effects as soon as the carrier is installed open. A registration that commits between the batch and the readback therefore yields `landed_invariant_failed` with `registry_nonempty` and a positively observed v82. It is reconciled only by a separately bounded read-only observation (`--status` after the registration releases), never by releasing tokens, closing admission, forcing quiescence or reapplying. Counts, the marker and the installation observation timestamp are preserved in the receipt.
4. **Carrier install time (H-2 leg 3):** the receipt time of the structural readback is the control timestamp the C2 envelope records at E1.2; it is not read back from the table, whose row keeps the epoch `changed_at` until the first guarded close.
5. A later readback must not require the row to stay open: the E4 operator closes and reopens it.

## Offline proof

`tests/d1-migration-window-v81.mjs` (pins, byte derivation from the staged carrier, status, one apply on populated Events with exact rows preserved, refusals before any write, the numbered guard run raw on wrong predecessors, atomicity, a lost response that still landed, an unreadable landing, marker drift and the classifier on real reads) and the existing `tests/event-write-admission.mjs`, `tests/events-admission-operator.mjs`, `tests/event-authority-switch.mjs`, `tests/events-authority-switch-operator.mjs`, `tests/events-history-import-driver.mjs` and `tests/worker-events-route.mjs`. From the carrier's numbering on, those tests use the chain that already contains the carrier (`tests/support/event-carrier.mjs`); the carrier-absent cases run on a chain capped below 0082.

## Boundaries

Historical (before the apply): the package was prepared offline only, with no provider call and no production read or write. Current state: the apply of 16 Dec 2026 is technically accepted ([acceptance](https://trello.com/c/yO6f8omz#comment-6b2242686d007edcf339b384)) and no repeat is authorized. E4 and C2 stay gated by the exact E4 L3 GO and the mandatory final fenced E4.3 pass; the dated E3 pass is not a substitute. No flag, Task, Access or R2 change is part of this carrier.
