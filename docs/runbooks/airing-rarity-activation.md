# Airing Rarity: activation of the rare notifications (AIR-1275)

**Run on 30 December 2026** ([evidence](../evidence/air-1271-1275-airing-rarity-fill-activation-2026-12-30.md)); acceptance of a natural hourly pass is open. [`scripts/airing-rarity-activate.mjs`](../../scripts/airing-rarity-activate.mjs) is phase 6 of [ADR 0322](../adr/0322-airing-rarity-is-a-derived-per-film-projection.md): it sets `film_airing_rarity_state.activated_at` once. A deploy, a schedule and the [fill](airing-rarity-backfill.md) never set it. The production run needs the owner's operation-specific approval.

## Preconditions

1. The fill reports `complete`, and `readiness.reliable` is true.
2. The evidence of ADR 0322 ("Sufficient evidence before phases 5 and 6") is recorded and shown to the owner, including the expected number of notifications (the fill's calibration).
3. The `D1_BACKFILL_*` operator credentials.

## Steps

| Step | Command (`node scripts/airing-rarity-activate.mjs ...`) | Writes |
| --- | --- | --- |
| 1. Dry run | no arguments | none |
| 2. Activate | `--apply --confirm activate-airing-rarity-notifications` | `activated_at`, once |

Outcomes: `ready` (dry run), `activated`, `already_active` (the moment is never moved), `not_ready` (nothing written), `schema_absent`, `not_activated` (the state changed meanwhile; run the dry run again).

## What follows

- The settings `rare` and `rare_find` appear on `/admin/settings`, both on, and the feed lists the two types.
- The launch is silent: only episodes opened after the latest of the notification baseline, `activated_at` and a setting's re-enable can get a rare reason.
- Acceptance: one natural hourly tick logs `notification_pass` without `rare` in `skipped`.

## Stop and recovery

Switch both types off on `/admin/settings`: no new rare reasons; stored notifications and every other kind stay. The fill's `--close` also stops new rare reasons (every answer becomes `unknown`).
