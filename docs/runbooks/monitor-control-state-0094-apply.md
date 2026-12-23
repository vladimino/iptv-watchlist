# Monitor control state, migration 0094: numbered 23 Dec 2026, not applied (AIR-1015)

**Status:** the Product Owner assigned 0094 on 23 Dec 2026. This page is the apply plan only. **The file is not applied.** Assignment, merge and deploy are not an apply GO. A deploy does not apply it. This page authorizes no production write, import or flag change. Present schema state is read live before any later apply.

Contract: [ADR 0272](../adr/0272-monitor-control-state-in-d1-and-silence-when-d1-is-unavailable.md), Accepted (node N1; the apply is N2). Predecessor: [0093](personal-stage-c-fields-0093-apply.md), applied and accepted.

## Package

[`0094_monitor_control_state.sql`](../../migrations/0094_monitor_control_state.sql) is [`staged/monitor-control-state.sql`](../../migrations/staged/monitor-control-state.sql) (comment lines removed, byte for byte) inside the version guard and version step. It creates the STRICT tables `monitor_control` and `monitor_incident`, seeds the one control row and raises the version to 94. It refuses any version other than 93, a missing no-downgrade trigger, an incomplete 0093 and an object already named like either table.

| Item | Value |
| --- | --- |
| File SHA-256 | `33b5d0edd42dad710635e1c1f67bd11b2b979b06bea2ea5bbcb6922a0427dc7e` |
| File git blob | `375f9d041e8f795f3c2a01a90196128349814a53` |
| Carrier SHA-256 | `8c892c524d5a906112b0884d6307438841fd076f0a0733e2d8ff02a5a0b3c661` |
| Carrier git blob | `24c1db91c56aceeb504c9a27596a6c41763c9672` |
| Window | `--window v93`, reference `scripts/d1-migration-window-v93-reference.json` |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` |

The operator SHA-256 and the manifest digest change with any operator or reference edit. Derive them at the exact GO checkout:

```
node -e "import('./scripts/d1-migration-window-production.mjs').then(o=>console.log('v93',o.v93ManifestSha256(),'operator',o.operatorSha256()))"
```

## Command (after a separate owner GO)

`--status` writes nothing. `--apply` needs a GO that names the checkout, both digests and the versions.

```
node scripts/d1-migration-window-production.mjs --target iptv --window v93 --status
node scripts/d1-migration-window-production.mjs --target iptv --window v93 --apply --through 94 --start 93 --confirm apply --manifest-sha256 <v93 manifest digest> --operator-sha256 <operator digest>
```

One atomic batch. No retry, restore or downgrade. An existing table is `partial_schema` or `predecessor_unverified` and writes nothing.

## Compatibility, risk and cost

Compatible additive: no existing object or row is touched, and no runtime code reads or writes the two tables (the Monitor keeps `monitor/state.json` in R2 until N3), so old and new Workers behave the same on v93 and v94. No index backfill and no quiet window. Write set: two tables with their automatic indexes, one seed row and the contract row.

## Readback

1. **Before:** `--status` shows version 93, one contract row, a verified chain, `facts.family.objects` 0, decision `apply`.
2. **After:** version 94, verified chain, `objects` 2, `controlRows` 1, `incidentRows` 0.
3. A lost response or unreadable readback is never read as not landed. The operator makes no second batch.

## Stop and recovery

Stop on a live version other than 93, an unverified chain, either table present, a digest mismatch or an ambiguous readback. A code rollback does not drop a table; the version does not go back.

Offline proof: `tests/migration-0094-monitor-control-state.mjs`, `tests/d1-migration-window-v93.mjs`, `tests/monitor-control-state-schema.mjs`.
