# AIR-729 D4: `measure_gate` `off → require` activation (9 Dec 2026)

Dated evidence of one owner-approved production operation. It is a record of what happened, not runtime authority: the present gate state is read live (`scripts/measure-gate-production.mjs --target iptv --status`), never from this file.

## Authorization

The owner approved the operation ("разрешаю") against the prepared [GO envelope](air-729-d4-final-preflight-2026-12-09.md); the Controller recorded the GO and the exact command on the card (9 Dec 2026, 23:00 UTC), assigned the operation identifier `air-729-d4-require-20261209-225948` (administrative attribution, not a secret) and, at 23:04 UTC, withdrew a separate confirmation gate: the approval stands as the owner's acceptance of the stated operating conditions (no manual `scripts/d1-backfill.mjs` or `scripts/offline-import.mjs`), checked against the available read-only evidence. One execution, no retry.

## Live recheck immediately before the write (23:06-23:07 UTC, SELECT/GET only)

| Item | Result |
| --- | --- |
| Serving Worker | deployment `c398f0b0-1727-4b16-9333-5bb42fc6fbb8`, version `0e7aba93-2173-4efb-8581-deae3a3ca032`, 100 %, `created_on` 22:54:33 UTC (#1430), unchanged between the two rechecks |
| `main` / operator | `aff42702`; operator commit `2763ea3f` (#1405) contained; `CI/CD` success, no queued or in-progress run |
| Status (23:07:17 UTC) | schema v72, 24/24 definitions, mode `enforce`, revision 2, gate `off`, gate revision 1, `requireDecision` `ready` |
| Full chain (23:06:04 UTC) | `d1-migration-window-production.mjs --target iptv --window v71 --status`: `chain.verified` true, `missing`, `changed`, `extra`, `early` empty |
| Writers | Catalog Enrichment: one running instance `ce-00000132`, run-record witness `0e7aba93` (the serving version), its own live lease `lease-ce-00000132-0`, no successor. Producer: no nonterminal instance. EPG: none (no live external lease) |

## Operation (23:07:47 UTC, exit 0)

```bash
node scripts/measure-gate-production.mjs --set-gate require --target iptv --confirm set-gate --expect-schema-version 72 --expect-mode enforce --expect-revision 2 --expect-gate-revision 1 --operator air-729-d4-require-20261209-225948
```

Result `writeState: committed`: one compare-and-set `UPDATE` of `film_metadata_provenance_control` id 1 at 23:07:51.182 UTC. The operator reports `rowsWritten` as unavailable (the shared D1 adapter returns no per-batch metadata; the Cloudflare account telemetry is the source). D1 bookmarks: before `000028ff-00003044-0000513c-d1bce886384533b72af02d772f8a3fcc`, after `000028ff-00003050-0000513c-e3d92fef2fa93a1b10f4ae9594596487`.

## Readback (separate `--status`, 23:07:58 UTC)

| Item | Before | After |
| --- | --- | --- |
| Control | mode `enforce`, revision 2, gate `off`, gate revision 1 | mode `enforce`, revision 3, gate `require`, gate revision 2, `updated_by` the operation identifier, `updated_at` 2026-12-09T23:07:51.182Z |
| Definitions | 24/24 | 24/24, `missing` and `mismatched` empty |
| Decisions | `requireDecision` `ready` | `requireDecision` `already_require`, `rollbackDecision` `ready` |
| Append-only counts | receipts 8341, with measurement 1279, metadata history 812, owner commands 0 | receipts 8342, with measurement 1280, metadata history 812, owner commands 0 (none lower) |
| Observational | scoped open receipts 1 (oldest 23:07:34 UTC) | scoped open receipts 0, metadata field rows 2730 |

The Catalog Enrichment instance that followed (`ce-00000133`, witness `0e7aba93`) completed normally (run record phase `retired`) and no Catalog Enrichment instance was `errored` at 23:08 UTC.

## Not done

No rollback, forced handover or rollover, pause of D6 (AIR-814), migration, other flag, Task or Access change, and no manual producer operation. The gate-first rollback (`--set-gate off` with the then-live pins, then the code) stays a separate owner GO. Natural coverage evidence under `require` is the criterion of [AIR-636](https://trello.com/c/0jJADYxg), read independently; this record does not claim it.
