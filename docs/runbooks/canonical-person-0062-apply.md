# Canonical Person inert schema, migration 0062: prerequisites, readback, validation and forward-only rollback (not applied)

**Status:** delivered by [AIR-752](https://trello.com/c/zYq1m9RY) (card S1 of [ADR 0236](../adr/0236-canonical-person-lifecycle-and-person-enrichment.md), Accepted). The file is in the repository and **not applied**; a deploy applies nothing. Applying it is card O1 ([AIR-760](https://trello.com/c/LI1BhvsG)), a separate owner-gated operation. Whether it has been applied is read live (`schema_contract`, the `canonical_person_authority` row) and from a dated evidence page, never from this paragraph. **This runbook authorizes no operation.**

## What the file is

`migrations/0062_canonical_person.sql` follows a complete version 61 and refuses anything else before it creates an object (a refusal inserts `id` 0, which `CHECK (id = 1)` always forbids, so it aborts even when the singleton row is missing). The version becomes 62 and never goes down. If another migration lands on `main` first, the file is renumbered and re-pinned before merge; the GO names the merged number and the predecessor version.

It is **inert** (ADR 0236 decision 11, step 1):

- It creates ten STRICT tables: `canonical_person_authority` (marker `legacy`, claims `off`, generation 0), `canonical_person_cas` (batch fence), `person_record`, `person_record_external_id`, `person_record_alias`, `film_person_credit_record`, `person_key_claim`, `person_redirect`, `person_merge` and `person_merge_member`, their indexes and 43 triggers.
- It writes exactly three things: the marker row, its fence row and the `schema_contract` version. No Person, record, evidence, credit, claim, redirect or merge row is written, and no legacy row is copied.
- It changes **no** existing table, column, index, trigger or row. The legacy `person`, `person_external_id`, `person_alias` and `film_person_credit` stay the authority and keep their shape. Legacy duplicates (two Person rows holding the same trusted TMDB id, a human under two roles and sources) cannot make it inapplicable: it adds no unique index over a legacy table. `tests/migration-0062-canonical-person.mjs` applies it over exactly such a database.
- Shadow tables accept a write only while the Film/Person marker is `d1`/`open`. `person_key_claim` additionally refuses every insert while `canonical_person_authority.claims` is `off`, so no claim is enforced by this migration.
- A canonical Person row minted later stores its own id in the legacy `person.role_id` column (which stays `UNIQUE NOT NULL`); the column stops being authority (decision 1). No rebuild of `person` is needed.
- The Person revision fence is the existing `canonical_revision` (kind `person`) and the receipts are the existing `canonical_write_receipt` (target kind `person`).

The dormant repositories are `src/canonical-person-store.js`. The Worker does not import them and they are not bundled.

## Prerequisites (checked immediately before the GO is used, not remembered)

1. `schema_contract` holds exactly one row with `version` 61, and `0061` is applied. The Film/Person authority marker, the Catalog Enrichment state and every earlier migration of the pending chain are read live.
2. The GO names the live Git blob and SHA-256 of the file on `main` (`sha256sum migrations/0062_canonical_person.sql` from the merged commit), the production account and the D1 `iptv` database identity, and the execution path. The path is the one used for the earlier single-file applies (one D1 batch of the statements of the unchanged file, `retries:0`, read back before any further step).
3. A short, quiet window: no other migration, import, cutover or producer chain in flight; no held Film/Person marker. The apply writes three rows and creates empty tables, so no long window is needed.
4. A before-state read-only capture in the same window: the `schema_contract` row, the Film/Person marker (mode, cutover, generation), the counts of the four legacy Person tables and the feature flags.

## Readback and validation (read-only; all must hold, recorded in a dated evidence page)

`src/canonical-person-store.js` exports the same queries as `VALIDATION_QUERIES` and the expected values as `EXPECTED_VALIDATION`; `tests/migration-0062-canonical-person.mjs` runs them on a scratch database.

| Check | Query | Expected |
| --- | --- | --- |
| Schema version | `SELECT version FROM schema_contract WHERE id=1` | `62` |
| Tables | exact-name count of the ten tables in `sqlite_master` (`VALIDATION_QUERIES.tables`) | `10` |
| Indexes | exact-name count of the nine named indexes (`VALIDATION_QUERIES.indexes`) | `9` |
| Triggers | exact-name count of the 43 named triggers (`VALIDATION_QUERIES.triggers`; names come from `PERSON_OBJECTS`, no LIKE patterns) | `43` |
| Marker | `SELECT mode\|\|'/'\|\|claims\|\|'/'\|\|generation FROM canonical_person_authority WHERE id=1` | `legacy/off/0` |
| Fence row | `SELECT COUNT(*) FROM canonical_person_cas WHERE id=1` | `1` |
| No shadow row | the sum of `COUNT(*)` over the eight data tables | `0` |
| Legacy untouched | the four legacy Person table counts | equal to the before-state capture |

Also read `PRAGMA foreign_key_check` (no row). Nothing in the readback writes. The dormant repositories fail closed: `readPersonSchema` reports `absent` only when none of the named objects exist and `invalid` for any partial or missing-row state. Every evidence write carries its commit-time fence even when the data is already stored, and a stored same-key conflict is cleared only by an explicit `corrections` entry with provenance. `person_record_external_id.provenance_json` is an append-only document (`observation` as first received plus an `events` history of conflicts, trust changes and corrections), so neither the original source evidence nor a quarantine reason is overwritten. An event already in a row's history is never applied again: an old conflict redelivered after its correction does not reopen the key, and a consumed correction is refused against a later conflict. Readiness compares exact (type, name) pairs.

## If the outcome is unknown

A lost response is settled by readback, never by repeating the call. The file cannot run twice (it refuses anything but version 61), so a repeat after a committed apply is refused with zero writes, but the outcome is still judged from the readback. A version that did not move together with an existing table is a partial transport and is an owner escalation, not a retry.

## Rollback is forward-only

The version never goes down (`schema_contract_no_downgrade`). Before any use the tables are empty and nothing reads them, so reverting the code leaves the schema harmlessly in place. Removing the objects is a **new numbered migration** (drop of the ten tables, with a guard that every one is empty) with its own owner GO; dropping a table or a trigger by hand is not a rollback. After the later operations of ADR 0236 write shadow rows, the rollback is the authority revert of decision 11, step 7 (a generation-fenced batch that loses no write), not a schema change.

## What this does not do

No production D1 or R2 write, flag, Scheduled Task, model or TMDB call, producer run, authority change, claim enforcement or backfill happens because of this file or this runbook. O2 (baseline reconciliation), O3 (the atomic authority transition and claim enforcement) and every later operation are separate owner-approved outcomes with their own plans.
