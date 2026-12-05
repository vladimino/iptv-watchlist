# AIR-760: 0058 operator and L0 preflight (5 Dec 2026)

Dated record of the preparation of the Canonical Person O1 operation ([AIR-760](https://trello.com/c/LI1BhvsG), ADR 0236 card O1). **This is not a GO and not an apply.** No production write was made: every production read below is a `SELECT` or a read-only tool (`rows_written` 0, `changed_db` false). Applying 0058 needs the owner's separate, operation-specific L3 GO on the exact plan; the read-only values here are a baseline that a fresh `--status` must replace immediately before any apply.

## Delivered

- `scripts/canonical-person-0058-production.mjs`: the dormant operator (`--status`, `--apply`). The `--window v56` operator of AIR-742 stops at `--through 57` and cannot apply `0058`, and the 0058 runbook named no executable path, so an operator was the missing piece. Procedure and decision table: [runbook](../../runbooks/canonical-person-0058-apply.md#operator-air-760-dormant-until-the-owners-go).
- Review P1 (owner review of 2e8a951, strict read path): reads now use the strict `exactBinding` transport of the identity writer operator, values are validated before coercion, and a malformed readback after the batch is `write_uncertain`. Building the regression test through the real production composition also found that the statements must be sent pre-rendered (two `CREATE TABLE` statements hold GLOB wildcards `?`); through `bind()` the apply would have stopped with `failed` before any batch was sent. Dropping `exactBinding` makes the new test fail (PRAGMA answer without a result array returned exit 0).
- `tests/canonical-person-0058-production.mjs` (core): arguments, status on a v57 stand-in (no batch sent), one 66-statement batch with readback, repeat refused (`already_applied`), refusals that send nothing (version 56, partial schema, a Person authority table before the apply, missing 0057, held or missing Film/Person marker, wrong or altered file), a proven statement rejection (`statement_failed`), a lost response (`write_uncertain`, never retried) and a readback mismatch when a legacy row moves.

## Pins (recomputed on `main` `f28aaeae5689bf42392524326640d9daeaab82a0`)

| Item | Value |
| --- | --- |
| `migrations/0058_canonical_person.sql` Git blob | `6070502ffbeb57dc1123a835bfbe4b2fa99bb0b5` (equals the AIR-752 handoff) |
| `migrations/0058_canonical_person.sql` SHA-256 | `aa56aec3924ac019f589f2883582398f431877a85346198f2498e6407cf5b633` |
| Statements (CASE-aware splitter of `scripts/published-epg-production.mjs`) | 66: 1 guard, 10 `CREATE TABLE`, 9 `CREATE INDEX`, 43 `CREATE TRIGGER`, 2 marker/fence `INSERT`, 1 version `UPDATE` |
| Splitter of `scripts/discovery-production.mjs` | also 66 pieces (agrees); the `scripts/metadata-cache-production.mjs` splitter gives 109 and cuts every trigger body, so it is not used |

The operator and its test digests are those of the merged PR that delivers them, not of this record.

## Live read-only baseline (about 09:02-09:10 UTC; 10:02-10:10 Madrid)

- D1 `iptv` is `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` (the only other database is the `iptv-air703-scratch` scratch copy).
- `schema_contract`: one row, version **57**. Person objects (the ten tables) present: **0**. `event_publication` rows 0 (0057 intact).
- Film/Person authority: `d1`, cutover `open`, generation 2 (the same as before 0057).
- Legacy Person tables, the before-state for "legacy untouched": `person` 57,803; `person_external_id` 56,426; `person_alias` 57,464; `film_person_credit` 116,650. These move with ordinary Producer and Catalog work, so the apply-time value is the operator's own read inside the invocation.
- Feature flags (`feature_flags` tool, `storage` not accessed): `EVENTS_PUBLICATION` absent (effective off); `MONITOR` on; no Person or authority flag exists.

## Not checked here (to do in the window, before the GO is used)

Cloudflare Workflow instances in flight, the Scheduled Task registry, a Watchlist promotion in flight, the actual quiet window and the deployed revision serving schema 57; `--status` through the operator itself (it needs `D1_BACKFILL_*`, which this session did not use). The Person tables are empty and nothing reads them, so a deployed Worker that does not import `src/canonical-person-store.js` is compatible by construction, but that is a code fact, not a live observation.

## Proposed plan for the owner (needs the owner's GO)

1. A fresh coordinator `--status` in a short quiet window (decision `apply`, digest equal to the pin above).
2. One `--apply --confirm apply --migration-sha256 <digest>` invocation, no retry.
3. Readback and a dated apply record: version 58, 10/9/43 objects, marker `legacy/off/0`, fence 1, zero shadow rows, legacy counts and the Film/Person marker unchanged, `foreign_key_check` empty, both Time Travel bookmarks.
4. Forward-only rollback only (a new numbered migration with its own GO). O2 reconciliation, claim enforcement and activation are not part of this operation.
