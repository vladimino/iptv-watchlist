# Events history import: pinned tool, passes, owner decisions and stop conditions

Status: **prepared, not executed.** [AIR-793](https://trello.com/c/0otIw9S9) delivers the tool inert; its schema (0070) is applied — see the schema apply package below — but no import pass was run against production. A production run needs its own owner-approved L3 plan ([AIR-794](https://trello.com/c/LJzpZTIT)), which names the exact commit of this tool. Authority for the design is [ADR 0240](../adr/0240-events-are-d1-owned-relational-facts.md) decision 8 (H1 and H2); the contract of the tool is in [Events](../reference/domain/events.md#delivered-inert-events-history-import-tool-and-manifest-air-793-adr-0240-decision-8-h1-and-h2) and the schema in [D1 schema](../reference/data/d1-schema.md#events-history-import-manifest-schema-v70-applied-8-dec-2026).

## Version pins

| Item | Value | Where |
| --- | --- | --- |
| Tool | `events-history-import/1` | `TOOL_VERSION` in `src/event-history-import.js`; `node scripts/events-history-map.mjs version` prints it |
| Mapping | 1 | `MAPPING_VERSION`; recorded in every manifest row it applied |
| Schema | `migrations/0070_event_history_import.sql` (numbered, applied 8 Dec 2026; predecessor v69) | exact guard/bump and pins in the schema apply package below; admission/apply under the global D1 schema delivery gate with its own owner GO |
| Publisher | `src/event-record-store.js`, the shared archive admission (`archive` option) | the same statements and assertions as the live publisher, under the legacy fence |

A pass records its `tool_version`; an open pass of another version is abandoned, never continued. The L3 plan must restate these pins and refuse to run if any differs.

## Schema apply package (AIR-794, numbered 0070)

Status: **applied 8 Dec 2026** ([evidence](../evidence/d1-migration/air-794-0070-apply-2026-12-08.md); independent Controller acceptance recorded on the card). The base Events schema (0059, 0062, 0066) was applied by [AIR-873](https://trello.com/c/ErCrobvC); 0069 ([AIR-850](https://trello.com/c/s1l6mDEw)) is applied (owner-confirmed, readback v69/chain verified 8 Dec 2026 09:40:46 UTC; its documentation delivery [#1360](https://github.com/vladimino/iptv-watchlist/pull/1360) has merged during this preparation (registry 0069 row updated there; this package appends 0070 after it, resolved keep-both), and the final independent v69 readback is re-taken at admission). The remaining carrier is the staged manifest above, now numbered **0070** with exact predecessor **v69**. This section is the exact L3 package; the production apply needs its own operation-specific owner GO naming these pins, after independent exact-head review and Controller admission re-verification of the number/predecessor (no competing numbered PR was open at preparation).

- **Class: compatible additive.** Four new empty STRICT tables, four indexes and eight guards that sit on the new tables only; no existing row is rewritten except the `schema_contract` version bump (69 to 70), and nothing is activated. No global quiescence, no quiet proof, no flag-off attestation and no full export: no Worker writer or reader touches the new tables (the only writer is this offline tool under its own later L3 plan), so ordinary concurrent writes to pre-existing tables are not drift. The legacy removal-link disposition keeps its agreed pre-apply planning boundary (step 6 below, existing `legacyLinkDisposition` over imported facts); no index for it is added by this file and none is proven necessary before admission — actual import/dispositions remain [AIR-795](https://trello.com/c/zY7U82fO).
- **Mechanical derivation.** Numbered form = predecessor guard (one `schema_contract` row at exactly v69) + the reviewed staged guard/DDL body **verbatim** (staged blob `16b4162deee9d73d6445abb95f40ded039e3acca`; the staged copy is removed) + the downgrade-trigger re-assertion + the version bump to 70. No DDL was changed.
- **Operator.** The existing `scripts/d1-migration-window-production.mjs` gains `--window v69` (69 to 70) following the v68 pattern, scoped to the Events facts only (authority marker, new-table counts, journal/record samples) plus the full pinned-reference chain check (`scripts/d1-migration-window-v69-reference.json`, generated; the prior accepted AIR-873 `canonical_producer_chain` alternate carried unchanged, nothing broader). Earlier manifests are not rewritten. No new operator framework.

| Pin | Value |
| --- | --- |
| File | `migrations/0070_event_history_import.sql` |
| File SHA-256 | `b370b067653c1c5be15b7a5a59066850a8f6b10904e084d33ae69a405e3849fe` |
| File blob | `b68370f0083dd19eaf559aedeb1521509fe9dcd2` |
| Manifest SHA-256 (`--window v69`) | `0ecbcd029a20253777f27c601ac4553600b594830d36d9031aef17e4b985e6ab` |
| Operator SHA-256 | `2469dc6ac00bcba9812b13af7413bd7a027622120ffbc4f3f997431bbaeea45c` |
| Reference SHA-256 | `ce3f6539f11ffe67046af0af14e63061fb98e360bee654ad51af06f7ec15b3e0` |
| Target | production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` |

```bash
# read-only status (writes nothing):
node scripts/d1-migration-window-production.mjs --target iptv --window v69 --status
# the apply (only under the exact owner GO naming the pins above; one atomic batch, no retry):
node scripts/d1-migration-window-production.mjs --target iptv --window v69 --apply --through 70 --start 69 --confirm apply --manifest-sha256 0ecbcd029a20253777f27c601ac4553600b594830d36d9031aef17e4b985e6ab --operator-sha256 2469dc6ac00bcba9812b13af7413bd7a027622120ffbc4f3f997431bbaeea45c
```

- **Prechecks (live, in the apply invocation).** Target identity; `schema_contract` at exactly v69 with the full definition chain verified against the pinned v69 reference (the one accepted AIR-873 alternate and nothing broader); none of the sixteen new objects present (partial presence refuses); the Events authority marker a single `r2`/0 row; a Time Travel bookmark (`before70`) before the batch, then a fresh reread immediately before sending. There is no quiet/flag proof to expire: the observation that justifies the send is the reread itself.
- **Apply and bounded readback.** One atomic batch (retries: 0), then immediate readback: version 70 exactly once; chain definitions verified against the v70 reference; the four tables, four indexes and eight guards present; all four new tables empty; the authority row unchanged (`r2`/0); invariant samples (film/journal/record rows seeded or counted before) preserved as SQL guarantees them — pre-existing object definitions and rows are untouched by this file (only `schema_contract` changes), while unrelated live rows may legitimately move through ordinary writers and are **not** scanned and **not** required to be globally unchanged. (`PRAGMA foreign_key_check` is proven by the offline fixtures only; window v69 does not run it live and no global scan is introduced to satisfy the wording.) A lost/unknown transport outcome stops the operation as `write_uncertain`: take a fresh read-only `--status`, never retry the batch blindly; a proven statement rejection that leaves the exact before-state ends as not applied. Code rollback never reverts D1; recovery is forward-only.
- **Exclusions.** This package imports nothing (the passes below remain the separate L3 plan steps 0-8 of [AIR-795](https://trello.com/c/zY7U82fO)), switches no authority (AIR-720), and changes no flag, Task or Access.
- **Offline proof.** `tests/d1-migration-window-v69.mjs` (pins, generated-reference equality, read-only status, populated apply with preservation, refusals, atomic/lost/readback failures, concurrent-write tolerance), `tests/event-history-import-schema.mjs` (constraints/triggers on the numbered file over the v69 predecessor) and `tests/event-history-import-manifest-candidate.mjs` (populated predecessor fixture). Dated record: [AIR-794 numbered package proof](../evidence/events/air-794-0070-numbered-package-2026-12-08.md). Timings are order-of-magnitude only and gate nothing; live counts are observed at preflight.

## What the tool will and will not do

It lists, reads and maps `events/items/` and writes the manifest, the archive Events and their aliases in D1. It never deletes, rewrites or lists anything outside `events/items/`, never touches `events/pub/`, any outbox or any other prefix, never writes R2, never changes a flag, a Scheduled Task or Access, and never switches the Events authority marker. Archive rows are invisible to every reader while the marker is `r2`; the tool refuses to run in any other state (`import_authority_not_r2`) and every write batch, including pass rows, observations, exceptions and dispositions, starts with the legacy fence (it aborts with `event_authority_stale`, writing nothing, if the switch lands first). It never chooses between conflicting keys and never invents an owner disposition.

Delivered with this card: the library, the migration and the offline measurement CLI. **Not delivered:** the driver that executes the passes against the production D1 and R2 (it belongs to the L3 plan and is not designed in advance), and no staging protocol (the AIR-792 raw sizes make a no-staging path the planning conclusion; the mapper confirms it on the real corpus, see step 2).

## Preconditions (all owner-gated)

1. Accepted ADR 0240 and this tool merged with green exact-head CI (no further implementation GO is needed). The L3 plan, its holdpoints and its operator are approved by the owner ([AIR-794](https://trello.com/c/LJzpZTIT)); this page grants nothing.
2. The numbered schema (0070) applied by the migration window procedure of [deployment](deployment.md) under the global D1 schema delivery gate (a separate owner GO; a deploy never applies it) and verified: schema version, the four tables, the triggers and the indexes by name, all tables empty.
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
