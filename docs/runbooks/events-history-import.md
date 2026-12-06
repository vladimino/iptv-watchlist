# Events history import: pinned tool, passes, owner decisions and stop conditions

Status: **prepared, not executed.** [AIR-793](https://trello.com/c/0otIw9S9) delivers the tool inert; nothing here was run against production. A production run needs its own owner-approved L3 plan ([AIR-794](https://trello.com/c/LJzpZTIT)), which names the exact commit of this tool. Authority for the design is [ADR 0240](../adr/0240-events-are-d1-owned-relational-facts.md) decision 8 (H1 and H2); the contract of the tool is in [Events](../reference/domain/events.md#delivered-inert-events-history-import-tool-and-manifest-air-793-adr-0240-decision-8-h1-and-h2) and the schema in [D1 schema](../reference/data/d1-schema.md#events-history-import-manifest-staged-unnumbered-not-applied).

## Version pins

| Item | Value | Where |
| --- | --- | --- |
| Tool | `events-history-import/1` | `TOOL_VERSION` in `src/event-history-import.js`; `node scripts/events-history-map.mjs version` prints it |
| Mapping | 1 | `MAPPING_VERSION`; recorded in every manifest row it applied |
| Schema | `migrations/staged/event-history-import.sql` (staged, unnumbered) | takes the next free number and an exact predecessor guard only when the owner schedules the schema apply under the global D1 schema delivery gate (its own delivery record, Controller and apply card) |
| Publisher | `src/event-record-store.js`, the shared archive admission (`archive` option) | the same statements and assertions as the live publisher, under the legacy fence |

A pass records its `tool_version`; an open pass of another version is abandoned, never continued. The L3 plan must restate these pins and refuse to run if any differs.

## What the tool will and will not do

It lists, reads and maps `events/items/` and writes the manifest, the archive Events and their aliases in D1. It never deletes, rewrites or lists anything outside `events/items/`, never touches `events/pub/`, any outbox or any other prefix, never writes R2, never changes a flag, a Scheduled Task or Access, and never switches the Events authority marker. Archive rows are invisible to every reader while the marker is `r2`; the tool refuses to run in any other state (`import_authority_not_r2`) and every write batch, including pass rows, observations, exceptions and dispositions, starts with the legacy fence (it aborts with `event_authority_stale`, writing nothing, if the switch lands first). It never chooses between conflicting keys and never invents an owner disposition.

Delivered with this card: the library, the migration and the offline measurement CLI. **Not delivered:** the driver that executes the passes against the production D1 and R2 (it belongs to the L3 plan and is not designed in advance), and no staging protocol (the AIR-792 raw sizes make a no-staging path the planning conclusion; the mapper confirms it on the real corpus, see step 2).

## Preconditions (all owner-gated)

1. Accepted ADR 0240 and this tool merged with green exact-head CI (no further implementation GO is needed). The L3 plan, its holdpoints and its operator are approved by the owner ([AIR-794](https://trello.com/c/LJzpZTIT)); this page grants nothing.
2. The staged schema numbered and applied by the migration window procedure of [deployment](deployment.md) under the global D1 schema delivery gate (a separate owner GO; a deploy never applies it) and verified: schema version, the four tables, the triggers and the indexes by name, all tables empty.
3. The Events authority marker read live as `r2` with its integrity contract intact. Read the live state, never this page.
4. The removal queue document read (read-only) for the legacy link disposition.

## Steps

0. **Offline rehearsal and measurement (no D1, no writes).** `node scripts/events-history-map.mjs map --dir <local copy>` or, under the L3 plan's read authority, `map --r2` (the bucket-scoped Object Read credential from the environment, strict listing, no retries; see [the credentials skill](../../.claude/skills/iptv-credentials/SKILL.md)). The output is aggregates only: objects, bytes, mapped, exceptions by code, types, the named normalizations, the **measured** maximum references, sources, details bytes and field bytes of the real mapper, logical ids and multi-key ids. It confirms or refutes the no-staging conclusion and gives the exception and conflict counts before any write. It is the first measurement of normalized sizes; AIR-792 measured raw bytes only.
1. **Baseline listing pass.** `listingPass(env, source, {kind: 'baseline'})` until `complete`. A failed pass is abandoned and restarted; committed pages stay. Record the pass id and its counters in the evidence.
2. **Read sweep.** `readSweep(env, source, {pageSize, maxRows})` scans the read queue once, in key order, and always advances past a key the source cannot serve. Act on its `verdict`: `continue` (call again with `after: next, carry: <the previous result>`, so the gone/changed keys of the earlier calls still decide the final verdict), `relist` (readable keys remain that answered 404/412: run a new `listingPass` with `kind: 'verification'`, then sweep again), `stop_absent` (nothing readable is pending but keys the latest complete pass did not list remain, see `absentKeys`: they are owed an owner decision, never dropped) or `done`. If a relist leaves the same keys unresolved twice, stop and report them. Review the named normalizations, the measured maxima against `INLINE_MAX_REFS` 1,000, `INLINE_MAX_SOURCES` 100, `INLINE_MAX_DETAILS_BYTES` 90,000 and `FIELD_BYTES` 80,000 and every exception row. An oversized Event is an `inline_bound_exceeded` exception and then a **separate** staging decision; it is never truncated.
3. **Apply sweep.** `applySweep(env, source, {pageSize, maxRows})` does the same for the apply queue: `continue` (same `after: next, carry: <previous result>` loop), `relist` (a key moved or vanished since it was read: relist, read-sweep, apply again), `owner_decision` (a conflict group waits for exact-etag dispositions, or a decision cannot be implemented: keeping a key as evidence without an alias after its alias was already issued is a named `alias_already_registered` blocker, never a deletion; `waiting` names the id, the keys and what is missing), `stop` (a key's bytes differ under the SAME etag, or the queue did not drain for an unexplained reason: do not retry) or `done`. Each object is re-read conditionally and must reproduce its recorded digest, then ONE fenced batch writes the Event, its references and its key and acknowledges the manifest. A lawful revision applies the same way; anything else is an `unclassified_change` exception. A lost acknowledgement is safe: the manifest update is in the batch.
4. **Owner decisions, then resume.** For each `conflict_multi_key` group the owner names exactly one `canonical` key (an already imported key included, which must be confirmed canonical too) and for every other key `evidence` with an explicit `register_alias`; a sibling found later or a changed etag needs its own decision for that exact version. Each exception that is not a defect of the tool gets an `evidence_only` decision. `recordDisposition` stores a decision bound to the exact key and etag with its approval link; `applyExceptionDispositions` closes `evidence_only` exceptions; **conflict decisions need no separate step: run the apply sweep again** and the group resumes from the manifest and disposition facts alone (a restart after the canonical key was applied finishes the other keys without a new canonical choice; a choice the immutable Event refuses for an admitted identity is a concrete `unclassified_change` exception). The three conflict candidates of AIR-792 wait here; the tool offers no default and no inference.
5. **Verification passes.** Further complete listing passes (`kind: 'verification'`), each followed by the read and apply sweeps, until one finds nothing new, changed or absent. Objects written behind a cursor appear here.
6. **Legacy removal-link obligations.** `legacyLinkDisposition(env, queue)` with the queue document; `settled` must be true (no candidate, or none with a matching imported Event). A `match` entry lists the Event ids and keys of the owed attach and stops the switch until the owner decides how it is closed. No index and no DDL.
7. **Final fenced pass and parity.** After the writers' quiescence of ADR 0240 decision 8 (a later, separate L3 operation, not part of this tool), one `kind: 'final'` complete pass, the sweeps, then `verifyParity(env, source)`. It re-reads every manifest object, evidence-only ones included, and reports every difference: `unaccounted`, `gone`, `changed_since_import`, `digest_moved`, `evidence_undisposed`, `evidence_registered`, `alias_undisposed`, `canonical_undisposed`, `canonical_unregistered`, `alias_unregistered`, `applied_stale`, `applied_digest`, `applied_gen`, `body_difference`, `feed_order` (an equal-millisecond tie included, flagged `tieOnly`, never waived or repaired), `archive_without_manifest`. `switchReadiness(env, {legacyLink, parity})` then separates **`ready`** (a stable verification or final listing) from **`accepted`** (a stable `final` pass and an `ok` parity result computed against exactly that pass).
8. **Stop.** The tool ends here. The switch of the marker, the reader and writer wiring and the retirement of the legacy paths are other cards (AIR-720, AIR-795) and owner operations.

## What stops the switch

`ready` is false while any of these holds: no complete pass, an open listing, the latest complete pass being a `baseline` or an unstable one (it still found new, changed or absent keys), an unread (`listed` / `changed`) or `held` object, an open exception, a key a complete pass did not list (absent), the legacy link not assessed, or a legacy link `match`. A newer abandoned pass does not change readiness. `accepted` additionally needs a stable `final` pass that is also the latest attempted pass (an abandoned or open listing after it voids acceptance until a fresh complete `final` pass and its parity exist) and the parity result of exactly that pass. Neither runs or authorizes the switch.

## Rollback and recovery

Before the switch the import is invisible, so there is nothing to roll back for a reader. The tool deletes nothing (the manifest, exceptions and dispositions refuse deletes by trigger) and an archive Event is immutable except by a lawful revision. An abandoned pass is simply ignored; a wrong run is stopped by not continuing it. Removing imported archive rows or the staged manifest tables is a forward-only owner decision of its own, not an operation of this tool, and code rollback never reverts D1 data. If a parity mismatch cannot be explained, stop and report; do not repair.

## Verification of the tool itself (offline)

```bash
node tests/event-history-import-schema.mjs
node tests/event-history-import-mapper.mjs
node tests/event-history-import.mjs
node tests/event-history-import-transport.mjs
node tests/event-history-import-client.mjs
node tests/events-history-map.mjs
```
