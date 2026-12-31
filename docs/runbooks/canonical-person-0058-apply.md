# Canonical Person inert schema, migration 0058: prerequisites, readback, validation and forward-only rollback (applied 5 Dec 2026)

**Status:** delivered by [AIR-752](https://trello.com/c/zYq1m9RY) (card S1 of [ADR 0236](../adr/0236-canonical-person-lifecycle-and-person-enrichment.md), Accepted) and **revised before any apply** by [AIR-777](https://trello.com/c/Cq77w5Bf) (card S1b of [ADR 0242](../adr/0242-native-person-key-is-role-neutral-identity.md), Accepted 5 Dec 2026): the file was edited in place, with no teardown migration, because nothing had applied it. Every pin of the file before the revision (SHA-256 `aa56aec3…`, Git blob `6070502f…`, 66 statements, 43 triggers) is **superseded** and is refused by the operator. The exact revised approved bytes are Git blob `b96e1cbf7b9975fe789f994f148cefe218c7a152` and SHA-256 `1dbe29d39641d765b33138f206521cc2df761547eb9a6ddb088807d565a519c2` (68 statements, 10/9/45 objects), and the executable path is the operator `scripts/canonical-person-0058-production.mjs` of [PR 1247](https://github.com/vladimino/iptv-watchlist/pull/1247), re-pinned to exactly those bytes (see [Operator](#operator-air-760-dormant-until-the-owners-go)); O1 ([AIR-760](https://trello.com/c/LI1BhvsG)) needs a separate L3 GO on the revised file. The file was **applied to production D1 `iptv` on 5 Dec 2026** by card O1 ([AIR-760](https://trello.com/c/LI1BhvsG)) under a separate owner GO, schema only ([dated evidence](../evidence/film-person/air-760-0058-apply-2026-12-05.md)); a deploy applies nothing, and the operator refuses a second apply (`already_applied`). Whether it has been applied is read live (`schema_contract`, the `canonical_person_authority` row) and from a dated evidence page, never from this paragraph. **This runbook authorizes no operation.**

## What the file is

`migrations/0058_canonical_person.sql` follows a complete version 57 and refuses anything else before it creates an object (a refusal inserts `id` 0, which `CHECK (id = 1)` always forbids, so it aborts even when the singleton row is missing). The version becomes 58 and never goes down. If another migration lands on `main` first, the file is renumbered and re-pinned before merge; the GO names the merged number and the predecessor version. (This is pre-apply guidance and now historical: `0058` was applied on 5 Dec 2026 as this exact file, so the applied number and pins are immutable and the only rollback is forward-only, a new numbered migration with its own owner GO.)

It is **inert** (ADR 0236 decision 11, step 1):

- It creates ten STRICT tables: `canonical_person_authority` (marker `legacy`, generation 0; one switch, `mode`, no claims column), `canonical_person_cas` (batch fence), `person_record`, `person_record_external_id`, `person_record_alias`, `film_person_credit_record`, `person_key_claim`, `person_redirect`, `person_merge` and `person_merge_member`, their indexes and 45 triggers.
- It writes exactly three things: the marker row, its fence row and the `schema_contract` version. No Person, record, evidence, credit, claim, redirect or merge row is written, and no legacy row is copied.
- It changes **no** existing table, column, index, trigger or row. The legacy `person`, `person_external_id`, `person_alias` and `film_person_credit` stay the authority and keep their shape. Legacy duplicates (two Person rows holding the same trusted TMDB id, a human under two roles and sources) cannot make it inapplicable: it adds no unique index over a legacy table. `tests/migration-0058-canonical-person.mjs` applies it over exactly such a database.
- Shadow tables accept a write only while the Film/Person marker is `d1`/`open`. `person_key_claim` is empty at apply and takes only the claim that is the pure native-first function of the evidence; a native row (the key its own record id carries) is fixed, never untrusted and never rejected; competing owners of a claimed key are refused only once `canonical_person_authority.mode` is `canonical` (O3 flips that one mode and creates no claim).
- A canonical Person row minted later stores its own id in the legacy `person.role_id` column (which stays `UNIQUE NOT NULL`); the column stops being authority (decision 1). No rebuild of `person` is needed.
- The Person revision fence is the existing `canonical_revision` (kind `person`) and the receipts are the existing `canonical_write_receipt` (target kind `person`).

The repositories are `src/canonical-person-store.js`. The Worker does not import them and they are not bundled. Since AIR-1013 ([ADR 0276](../adr/0276-same-film-original-name-links-letterboxd-and-tmdb-person.md), Accepted) one writer, `writeRecordEvidence`, lives in `src/canonical-person-evidence-writer.js` (re-exported here), which the Worker bundles for the same-film name link; it writes only when the schema probe is ready and Person authority is canonical.

## Prerequisites (checked immediately before the GO is used, not remembered)

1. `schema_contract` holds exactly one row with `version` 57, and `0057` is applied. The Film/Person authority marker, the Catalog Enrichment state and every earlier migration of the pending chain are read live.
2. The GO names the live Git blob and SHA-256 of the file on `main` (`sha256sum migrations/0058_canonical_person.sql` from the merged commit), the production account and the D1 `iptv` database identity, and the execution path. The path is the delivered operator `scripts/canonical-person-0058-production.mjs` (AIR-760; the `--window v56` operator stops at `--through 57` and cannot apply 0058): one D1 batch of the 68 statements of the revised file, `retries:0`, read back before any further step.
3. A short, quiet window: no other migration, import, cutover or producer chain in flight; no held Film/Person marker. The apply writes three rows and creates empty tables, so no long window is needed.
4. A before-state read-only capture in the same window: the `schema_contract` row, the Film/Person marker (mode, cutover, generation), the counts of the four legacy Person tables and the feature flags.

## Operator (AIR-760, dormant until the owner's GO)

`scripts/canonical-person-0058-production.mjs` is modeled on the 0036 and 0038 operators and pins the file twice, independently of the caller's pin: SHA-256 `1dbe29d39641d765b33138f206521cc2df761547eb9a6ddb088807d565a519c2` and Git blob `b96e1cbf7b9975fe789f994f148cefe218c7a152`. A different byte is `migration_not_approved` and nothing is sent. Credentials come from the [credential conventions](../../.claude/skills/iptv-credentials/SKILL.md) (`D1_BACKFILL_*`, behind `NODE_USE_ENV_PROXY=1`).

```bash
node scripts/canonical-person-0058-production.mjs --target iptv --status
```

`--status` is strictly read-only and prints the pinned digest, the statement count (68), the object counts by exact name, the Film/Person marker, the four legacy Person counts and the decision. After the owner's separate GO and a fresh status that says `apply`:

```bash
node scripts/canonical-person-0058-production.mjs --target iptv --apply --confirm apply --migration-sha256 <full SHA-256 from status>
```

- **Decision** is `apply` only for a complete version 57 with `event_publication` present, no Person object, no Person authority or fence row, a Film/Person marker whose `cutover` is `open` and readable legacy counts. Version 58 with every object is `already_applied`, any other mix is `partial_schema`; none of them sends a statement.
- **The splitter** is the CASE-aware one of `scripts/published-epg-production.mjs` (68 statements: guard, ten tables, nine indexes, 45 triggers, marker, fence, version update). The splitter of the former `scripts/metadata-cache-production.mjs` (removed in AIR-821; `migrationStatements` is now in `scripts/production-operator.mjs`) cuts a trigger body at its inner `;` and is not used; the operator refuses a file whose statement kinds and counts differ.
- **Strict transport.** Every read goes through `exactBinding` and `accountedFetch` of `scripts/identity-evidence-writer-production.mjs` (`adapter.allStrict` with `exact: true` on the underlying adapter): the answer must be exactly ONE successful statement result that carries the rows array, a read that states a written row is refused, a singleton read with two rows is an error, and every count, version and generation is validated as a non-negative integer **before** coercion (null is not zero). Before the batch an unreadable state fails closed (`unknown_state`, nothing sent); after the batch an unreadable readback, `PRAGMA foreign_key_check` included, is `write_uncertain` with `retry:false`, never a committed exit 0.
- **Pre-rendered statements.** The 68 statements go out as the texts of the unchanged file (`{text}` items), not through `bind()`: two `CREATE TABLE` statements hold three GLOB wildcards `?` (`'person:?*'`) that `renderSql` would read as missing parameters. A SQLite stand-in does not exercise this; `tests/canonical-person-0058-production.mjs` runs the real production composition over a mocked D1 REST transport.
- **Readback** (independent, after the batch): version 58; 10/9/45 objects by exact name; marker `legacy/0`; fence row 1; zero rows in the eight data tables; legacy counts and the Film/Person marker equal to the operator's own read immediately before the batch; `PRAGMA foreign_key_check` empty. Any difference is `write_uncertain` with the problem names, never a retry. A proven statement rejection with the state read back as unchanged v57 is `statement_failed`.
- **Time Travel** bookmarks are read before and best-effort after. Restore is not part of this operator and needs its own owner GO.
- Offline proof: `tests/canonical-person-0058-production.mjs` (sqlite stand-in over the real chain; no production access).

## Readback and validation (read-only; all must hold, recorded in a dated evidence page)

`src/canonical-person-store.js` exports the same queries as `VALIDATION_QUERIES` and the expected values as `EXPECTED_VALIDATION`; `tests/migration-0058-canonical-person.mjs` runs them on a scratch database.

| Check | Query | Expected |
| --- | --- | --- |
| Schema version | `SELECT version FROM schema_contract WHERE id=1` | `58` |
| Tables | exact-name count of the ten tables in `sqlite_master` (`VALIDATION_QUERIES.tables`) | `10` |
| Indexes | exact-name count of the nine named indexes (`VALIDATION_QUERIES.indexes`) | `9` |
| Triggers | exact-name count of the 45 named triggers (`VALIDATION_QUERIES.triggers`; names come from `PERSON_OBJECTS`, no LIKE patterns) | `45` |
| Marker | `SELECT mode\|\|'/'\|\|generation FROM canonical_person_authority WHERE id=1` | `legacy/0` |
| Fence row | `SELECT COUNT(*) FROM canonical_person_cas WHERE id=1` | `1` |
| No shadow row | the sum of `COUNT(*)` over the eight data tables | `0` |
| Legacy untouched | the four legacy Person table counts | equal to the before-state capture |

Also read `PRAGMA foreign_key_check` (no row). Nothing in the readback writes. The dormant repositories fail closed: `readPersonSchema` reports `absent` only when none of the named objects exist and `invalid` for any partial or missing-row state. Every evidence write carries its commit-time fence even when the data is already stored. A rejected bridge assertion (`conflicting = 1`, never a native row) is stored with its source evidence in the append-only `provenance_json` document (`observation` plus an `events` history; a conflict's `observedAt` is the source's observation time, so a retry is the same event) and a write **never clears** it (a re-observation keeps it untrusted and a `corrections` input is refused; there is no whole-key quarantine or correction protocol, [ADR 0242](../adr/0242-native-person-key-is-role-neutral-identity.md)); the one-row `rejectKeyRow` of S2b sets it. Readiness compares exact (type, name) pairs.

## If the outcome is unknown

A lost response is settled by readback, never by repeating the call. The file cannot run twice (it refuses anything but version 57), so a repeat after a committed apply is refused with zero writes, but the outcome is still judged from the readback. A version that did not move together with an existing table is a partial transport and is an owner escalation, not a retry.

## Rollback is forward-only

The version never goes down (`schema_contract_no_downgrade`). Before any use the tables are empty and nothing reads them, so reverting the code leaves the schema harmlessly in place. Removing the objects is a **new numbered migration** (drop of the ten tables, with a guard that every one is empty) with its own owner GO; dropping a table or a trigger by hand is not a rollback. After the later operations of ADR 0236 write shadow rows, the rollback is the authority revert of decision 11, step 7 (a generation-fenced batch that loses no write), not a schema change.

## What this does not do

No production D1 or R2 write, flag, Scheduled Task, model or TMDB call, producer run, authority change, claim derivation beyond the dormant writers' own shadow, or backfill happens because of this file or this runbook. O2 (baseline reconciliation), O3 (the atomic authority transition, one mode flip) and every later operation are separate owner-approved outcomes with their own plans.
