# Airing Rarity schema apply (draft, AIR-1269)

**Draft: not executable.** [`migrations/staged/film-airing-rarity.sql`](../../migrations/staged/film-airing-rarity.sql) ([ADR 0322](../adr/0322-airing-rarity-is-a-derived-per-film-projection.md), [schema](../reference/data/d1-schema.md#airing-rarity-projection-staged-not-applied)) has no migration number, so there are no pins, no predecessor and no apply command. A deploy does not apply it.

## Before it becomes executable

1. The owner assigns the number ([schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068)); every earlier numbered migration is applied and accepted.
2. The numbered file adds the version guard (exact predecessor, none of the three object names present) and the version raise around the carrier statements, byte for byte, with its own refusal tests.
3. This page records the predecessor, SHA-256 and git blob, the command and the recovery point.
4. The owner gives the operation-specific apply GO.

## Planned checks

- Class: compatible additive. Two empty tables and one index on an empty table; no existing object or row changes; no code reads them yet.
- Target: D1 database `iptv`.
- Precheck: the live schema version equals the predecessor; no object named `film_airing_rarity`, `film_airing_rarity_state` or `film_airing_rarity_by_latest_day`; record a bookmark.
- Apply: the numbered file as one batch, once. No blind retry after a lost response: read the version and objects first.
- Readback: the new version; the three objects with the SQL of the file; both tables empty; no other object changed.
- Recovery: the tables are inert and empty. A code rollback leaves them; dropping them needs its own approval.

Applying the schema does not fill or activate the projection (ADR 0322 phases 2 to 6 have their own gates).
