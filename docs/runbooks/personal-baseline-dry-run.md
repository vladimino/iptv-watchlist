# Personal baseline dry run over a frozen export (ADR 0246 node I3, offline)

`src/personal-baseline.js` plans the relational conversion of the legacy Personal store from one frozen, manifest-pinned bundle and accounts every input exactly once. It is a dry run: it reads no production store, writes nothing, and executes no import, seed, catch-up, seal or flip. Producing the bundle from production and every G1/G2/G3 operation remain separate owner-approved work; this page authorizes none of them. The contract is the [Letterboxd user facts reference](../reference/integrations/letterboxd-user-facts.md#baseline-dry-run-over-a-frozen-export-air-838-dormant); the staged tables it plans rows for are in the [D1 schema contract](../reference/data/d1-schema.md#relational-personal-facts-air-836-adr-0246-node-i1-numbered-0073-applied-10-dec-2026-inert).

## Run it

```bash
node scripts/personal-baseline-dry-run.mjs <bundle.json> > plan.json
```

Exit 0 prints the full plan JSON to stdout (including `digest`, the SHA-256 of the plan without the digest field). A refusal prints one typed JSON line to stderr and exits 1; a usage error exits 2. The input file is never modified. Re-running on the same bundle, or on the same bundle with map/list order shuffled, prints the identical plan and digest.

## Bundle and manifest

The bundle is `{manifest, documents}`. `manifest` is `{id, complete: true, frozenAt, documents: [{key, sha256}]}` where each `sha256` pins one section of `documents` over canonical JSON (exported as `sectionDigest` from `src/personal-baseline.js`, so the exporter and the planner hash identically). Required sections: `links`, `records`, `claims`, `watchlist` (non-null). Optional sections may be pinned `null` when known-absent: `filmsListScan`, `diaryHistory`, `conflicts`, `reassignments`. Every section key must be declared, every provided section must be pinned and every pin must name a provided section.

Refusals are whole-run and typed: `manifest_incomplete` (no `complete: true`, a required section absent or null, any section key undeclared, a pinned section absent, a Watchlist inventory or the pointer absent, a non-null `reassignments` section missing its declared collections), `manifest_unpinned`, `manifest_digest_mismatch`, `manifest_inconsistent` (duplicate fact key or claim row, a scan `total` that disagrees with its films, a malformed record document, a non-null `diaryHistory` without an entries object, a pointer that does not name its retained snapshot at its version) and `input_too_large` (more than 250,000 records/scan/Diary entries or 2,000,000 observation occurrences). Content problems inside a sound freeze (an invalid observation, an alias without a record, a change row whose snapshot is gone, a snapshot newer than the pinned pointer) do not refuse the run; they are counted `excluded` with a reason in the plan. Every section key must be declared explicitly — known-absent optional sections are pinned `null`, never omitted.

## Reading the plan

- `accounting.personal`: `input = attributed + duplicate + pending + conflict + excluded`. Identity comes only from trusted, non-conflicting claims; S9/S10 outcomes count when they are present as claim rows, and nothing else (titles, slugs) attributes. A legacy inferred pair (`identity`/`inferredPairs` marks, unreadable provenance failing closed) never bridges attribution between its two ids, and neither does an id supplied only by the alias index. `dispositions` carries one row per input occurrence under its storage identity `(source_key, kind, observation_id)` with the full payload (including `effectiveOn`), effective/older marking for attributed rows, canonical pointers for duplicates and reasons for held or excluded rows.
- `accounting.floors` and `floorParity`: floors enumerated for the whole films-list scan and materialized through the retained comparator; `missingFact` and `olderThanFloor` are recomputed over the planned rows and must read zero before a Stage A flip is considered.
- `accounting.history`: planned entries under the `(origin, family, observationId, occurrence)` identity, `rolled_back` kept verbatim; `duplicate` and `conflict` count converged-record collisions.
- `accounting.watchlist`: `occurrences = seeded + duplicate + excluded` over raw source keys, bounded by `pinnedPointerVersion` (newer snapshots and ledger rows first seen after the pin are excluded out of bound), with `unresolvedKeys` for keys no Film claim covers and `null` witness times where the witness honestly has none. Selection mirrors the delivered I7 seeder (timed witnesses first in class order, then untimed — malformed times keep their key as NULL — then the ledger bounded by `first_seen_version`, retained changes witnessing as `retained_member`), proven by a same-inventory parity test against the real I7 seed on a scratch database. `watchlist.parity` recomputes the known-key inventory independently: `missingKeys` must be empty and `unseededKnownKeys` lists keys known only through exclusions, with reasons. `watchlist.prehistory.unobservedPrehistory` is `not_counted` by construction.
- `accounting.viewings`, `accounting.reassignments` (a proposed split classification only for genuinely applied, unreversed merges, mirroring the I1 writer, plus a separate executed-split audit that flags inconsistent ledgers), `accounting.conflictsDocument`, and per-Film `films[].coverage` recomputed from the planned open evidence through the I1 reader's trusted-claim lookup (proven against the real I1 reader on the staged schema); `historyState: migration_pending` when no Diary history section was frozen.

## Boundaries

- Offline fixtures only in this delivery: no production count, size or D1 limit is measured or claimed by a dry run.
- The planner classifies an already-converted reassignment ledger read-only; the split and merge themselves stay with the I1 writer under their own gates.
- The G2 freeze, create-only import package, chunk runner and delta planner built on this plan are described in the [Personal baseline import runbook](personal-baseline-import.md) (offline, AIR-902).
- A green dry run is evidence for planning G2/G3, not a GO for them. Code rollback removes the planner and its CLI only; legacy authority is untouched throughout.
