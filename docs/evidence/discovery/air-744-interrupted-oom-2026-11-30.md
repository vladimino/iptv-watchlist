# AIR-744: Discovery interruption on 30 November 2026

Read-only. Cloudflare Workflow history and Workers Observability for instance `discovery_c9e2365f0e41465fb30198f41bcbaa77_20` of workflow `iptv-discovery`. No chunk, lease, flag or data write.

| Fact | Value |
| --- | --- |
| Programme run | `c9e2365f-0e41-465f-b301-98f41bcbaa77` |
| Instance | started 20:22:11 UTC, ended 20:38:33 UTC, status `complete`, version `621a858b-322b-4bbc-88a5-6da8b18ba984` |
| Last useful checkpoint | `progress-37-1`, ended 20:33:51 UTC |
| Platform kills | `chunk-31-1`, `chunk-40-1` and `chunk-45-1`, attempt 1, error `Worker exceeded memory limit` |
| Retry of each kill | attempt 2 completed `busy` (the dead hop's lease was still held) |
| Fail-closed checkpoint | `chunk-50-1` ended 20:38:26 UTC, `progress: true`, `usefulProgress: false`, `stage: paused`, `checked: 0` |
| Stop | `plan-53-1` action `stop` reason `interrupted`; `stop-54-1` settled that reason |

The heap site inside the chunk was not measured. The stop afterwards is the existing rule: two hops that die before their checkpoint write `interrupted`, and the Workflow treated that as terminal until the next EPG commit even though the proof gate was eligible (`cheap_pass`).

Times above are UTC. 20:33 UTC is 21:33 Europe/Madrid.
