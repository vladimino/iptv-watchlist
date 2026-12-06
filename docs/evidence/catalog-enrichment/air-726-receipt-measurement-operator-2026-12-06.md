# AIR-726: dormant 0063 operator and offline proof (ADR 0244 node D2)

**Date:** 6 Dec 2026 (UTC). **Scope:** preparation only, as started by the owner on the card. **No production operation was performed and nothing was applied.**

## Verified offline

- `main` at `1947569` (AIR-725 merged). `migrations/0063_receipt_effect_measurement.sql`: SHA-256 `ba767d3fedb1468a063fd929fa381194f5ebbe214c2650d442c79d7a26d9f544`, Git blob `42245dd717eb39a8746bbaa583c437a6ffefc130`, 36 statements: identical to the runbook pins. The number is 0063 and the predecessor on `main` is 0062.
- Operator `scripts/receipt-effect-measurement-0063-production.mjs` (dormant) and `tests/receipt-effect-measurement-0063-production.mjs`, on the real migration chain: status sends no batch; apply sends exactly one batch of 36 statements, ends at version 63 with 23 + 2 + 2 columns, 2 indexes, 4 triggers, no new table, gate `off` (revision 1), every measurement column NULL, control `mode`/`revision` unchanged; a second apply is refused (`already_applied`); refusals send nothing for versions 60 and 61, version 63 or 64 without objects, partial columns / index / trigger, a missing predecessor trigger or table, no control row, altered bytes and a wrong SHA-256; a lost response is `write_uncertain` with no retry; a post-batch gate or control change is a readback mismatch; malformed REST answers fail closed.

## Not verified (limits)

- **Live preflight was not performed.** The live `schema_contract` version, serving Worker version and bookmark were not read in this session: a direct read through a general D1 connector was declined by the session's permission classifier, and the owner-credential `--status` path was not run. Whether production is at version 62 (migration 0062 is delivered inert and its apply is a separate GO, [AIR-720](https://trello.com/c/yO6f8omz)) is therefore **unknown here**. If it is not 62, the operator refuses with `predecessor_incomplete` and the earlier apply gates come first; it never applies them.
- The before-image is bounded to counts and the control row (no receipt row copy); see the runbook.

## Next

Owner runs `--status` (read-only) and, if `decision: apply`, gives an operation-specific L3 GO naming the pins above. The card stays open until then.
