# AIR-950 S9 read-only preflight (2026-12-15)

One production read, authorized after independent review PASS on `7d1dde5df4cb4f74e22ce097df8322734e1b1334`. The attempt is the envelope in [the S9 runbook](../../runbooks/film-admission-historical-reconcile.md): database `iptv`, id `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. No operator retry. No body pass, no S10, no write, no restore.

`continue` means the five required indexes matched and `film` is within the stop. It does not authorize a body pass.

| Field | Value |
| --- | --- |
| Decision | `continue` |
| SQL submissions | 2 |
| Metadata GETs | 2 |
| `film_count` | 15522 |
| `rows_read` | 16529 |
| `rows_written` | 0 |
| Attempts | null (the responses did not supply an attempt count) |
| Bookmark | `00002985-00000332-00005142-b6a39de4524eaa692990e9b432703123` |
| `startedAt` | 2026-12-15T16:25:31.824Z |
| `endedAt` | 2026-12-15T16:25:32.945Z |
| Classifier SHA | `7d1dde5df4cb4f74e22ce097df8322734e1b1334` |

The bookmark is the Time Travel reference read before the SQL. It does not pin those statements. No Film id, lid, title or provenance was read.
