# Activating the pruning of old published EPG generations

[ADR 0314](../adr/0314-old-published-epg-generations-lose-their-content-rows.md). Rules and bounds: [EPG and availability](../architecture/epg-and-availability.md#pruning-old-generations-adr-0314).

Turning the step on starts irreversible production deletion. It is a separate owner operation approval; a merge or deploy does not grant it. This page records no live value.

## Before

1. Confirm through the `feature_flags` readout that `PUBLISHED_EPG_PRUNE` is absent or `off`, and that the deployed Worker carries the step.
2. Confirm that the schema has `airing_history` (migration 0106) and `published_epg_generation.discovery_replayed_at` (0091).
3. Record the D1 size and the row counts of the three content tables, and the current time as the Time Travel reference.

## Turn on

Set the Worker variable `PUBLISHED_EPG_PRUNE=on` on `iptv`, then read it back. Nothing runs until the next publication.

## Verify

After each publication the Worker logs one `published_epg_prune` line. Expect `outcome: ok`, at most 60,000 `showRows`, and `remaining` falling until it is 0. A backlog needs several publications. `unproven` above 0 means those generations are kept because a started slot has no `airing_history` row (`unprovenRuns` names up to eight); they stay until someone resolves them. Check that the publication completed, and that Finds and the notification pass answer as before.

## Stop and recovery

Set the variable to `off`. This stops further deletion and restores nothing. Deleted rows are recoverable only through D1 Time Travel within its retention window, which restores the whole database.
