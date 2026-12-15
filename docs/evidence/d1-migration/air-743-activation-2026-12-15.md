# AIR-743: capture activation (15 Dec 2026)

Card: [AIR-743](https://trello.com/c/4WmOiVM0). Checkout: `841d033beedb4a87a198e91a84b9e8d59a9aca64`. The owner L3 GO is the Controller record on AIR-743 (comment `6b213b5134aea387fe144ff5`, 15 Dec 2026 13:06 UTC / 14:06 Madrid), after the Controller reconfirm of the pins at 14:06 Madrid. One `installWatermark` through `scripts/watchlist-discovery-activation.mjs`. No retry. No backfill, forced Sync, Discovery, TMDB, flag, Task or Access change.

## Preflight

`node scripts/watchlist-discovery-activation.mjs --status --target iptv` at 13:07:26 UTC (14:07 Madrid). Exit 0. `writes` false. The pins matched the approved envelope.

| Pin | Value |
| --- | --- |
| Operator SHA-256 | `b2b77b89faf56ebb53ad31a5bd7c9e3ede64e91cf4eeefaf258f27ebbfb19a13` |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` |
| schema | 79 |
| authorityGeneration | 3 (open d1) |
| wakeMode | off |
| wakeGeneration | 0 |
| pointerVersion | 29 |
| epoch | 1 |
| watermarkRows | 0 |
| handoffRows | 0 |
| ackRows | 0 |

## Activate

One invocation, exit 0, at 13:07:41 UTC (14:07 Madrid). `outcome` `installed`, `status` `landed`, `attribution` `this_batch`, `version` 29, `writes` true, `retry` false. GO link: `https://trello.com/c/4WmOiVM0#comment-6b213b5134aea387fe144ff5`.

## Operator readback

The following `--status` was a separate read, exit 0, `writes` false. Schema 79, authority generation 3, wake `capture` generation 1, pointer 29, epoch 1, watermark rows 1 at version 29, handoff rows 0, acknowledgement rows 0. Independent Controller acceptance is a separate observation.
