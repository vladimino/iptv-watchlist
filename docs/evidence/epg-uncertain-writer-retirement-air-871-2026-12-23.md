# AIR-871: retirement of the `uncertain.json` writer (offline)

[AIR-871](https://trello.com/c/oN3PjoNI) · 23 December 2026 · base `ddbcab3` · L0, offline. No production read or write.

## Reader check

The [AIR-749 audit](architecture/air-749-d1-native-architecture-audit-2026-12-04.md) found two writers and no reader. Repeated on the base commit:

- `git grep "uncertain\.json"` over the whole tree found, as code, only the two `saveJSON` calls in `src/worker.js`: the `intent` unit of the sealed `publish` step and the tail of the unsealed commit. The other hits are documents and `tests/fixtures/ratings-inline-parity.json`, a recorded snapshot that no test or script loads.
- No route, MCP tool, admin view, script, runbook or workflow names the key. The `BUCKET.list` calls of the Worker are prefix-scoped (`events/items/`, `started/`, diagnostics, import prefixes), none of which covers it. Outside the Worker, the `full_bucket` mode of `scripts/r2-snapshot-export.mjs` lists and downloads every object, this one included, generically; nothing consumes its content. The unprefixed listing in `scripts/local-store.mjs` empties a local bucket.
- The build takes `src/worker.js`, so the bundle has no separate caller.

A reader outside this repository (for example a person browsing R2) cannot be excluded by a code search.

## Change and effect

Only the two writes are removed. `scanEPG` still computes the list and `stats.uncertain` / `stats.duplicate_slot`; the sealed staging payload still carries `uncertain`, so its shape is the same for a run that spans the deploy. The list itself, a sample of at most 100 rows, is no longer kept after a commit.

[ADR 0096](../adr/0096-bounded-seal-publication-steps.md) and [ADR 0145](../adr/0145-epg-seal-publication-only-staging.md) describe the write as it was; accepted text is not edited. [ADR 0237](../adr/0237-d1-native-target-architecture.md) lists this family to be migrated or retired by its own design or owner decision; that decision is the owner-approved registration of this work and the 23 December 2026 go-ahead to start it, both on the card.

## Checks

- `tests/epg-uncertain-writer-retirement.mjs`: the unsealed commit end to end and the sealed `publish` step put no `uncertain.json`, keep the reported counts, and still fail on a refused write of a remaining object.
- `tests/discovery-seal-publish.mjs`: the whole staged publication ends with no `uncertain.json`.
- One-off comparison of the unsealed commit on the base and the changed source with the same synthetic input: of 24 bucket keys only `uncertain.json` differs, and the final reply is identical.

The existing R2 object is not deleted.
