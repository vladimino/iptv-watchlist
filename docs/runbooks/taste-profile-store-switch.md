# Switch the taste profile to its D1 records (AIR-1192)

> **A production write (`apply`, `rollback`) needs its own owner approval.** This page is the procedure, not the approval. Merge and deploy switch nothing.

The D1 tables of migration 0064 (`prediction_profile_record`, `prediction_profile_chunk`, [ADR 0245](../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md)) become the only authority of the active profile version and body. The switch is a data fact: one record has `active = 1`. There is no flag and no migration.

## What the deploy alone changes

No profile authority: no record is active, so every reader and writer keeps the legacy `prediction_profile` row and the R2 body. It adds the operator tool to `/mcp/ops`, the computed `recalculation` counts to the publication preview, and indexed lookups of the active record.

## Procedure (`/mcp/ops`, tool `taste_profile_store_operator`)

Run it with no publication in progress and no prediction run active.

1. `{"mode":"status"}`: expect `switched: false`.
2. `{"mode":"dry_run"}`: writes nothing. Continue only on `outcome: "ready"`. `problems` block the switch. `historyProblems` name older versions that stay only in R2 and in `prediction_profile`. When `currentEventExpected` is true, first confirm that the `taste_profile` Event of the current version is recorded: the imported record carries no publication marker, so a missing Event is no longer owed after the switch.
3. `{"mode":"apply","confirmGo":true,"expectedProfileGeneration":<expect>,"expectedVersion":<expect>,"expectedProfileHash":"<expect>"}`: one fenced batch imports the versions and activates the current one.
4. Readback `{"mode":"status"}`: `switched: true`, `parity: true`, `store.integrity: "ok"`, `store` equals `legacy`. `GET /api/enrichment/profile` answers the same version, hash, body and lineage as before.

## Rollback

`{"mode":"rollback","confirmGo":true,…}` with the `expect` of a fresh `status`. It only deactivates the record; the imported rows are immutable and stay. It is refused (`published_after_switch`) after a publication on the switched store, because that version exists only in D1: from then on the switch is forward-only.

A code rollback does not undo the switch. A Worker from before AIR-1192 reads the legacy row: that is correct only until the first publication on the switched store.

## After the switch

A publication writes D1 only: no `profile/versions/<n>.json` and no `profile/current.json`. The R2 objects and the legacy rows stay as history; the R2 `current.json` and the `profiles` listing of the diagnostics export no longer follow new versions.
