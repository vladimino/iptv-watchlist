# AIR-813 (D5c): offline exact apply candidate for the universal Film enrichment objects

**Date:** 8 Dec 2026 (local scratch runs). **Scope:** offline only. No production read or write
was performed by this preparation (one read-only operator `--status` attempt from the executor
session returned `unknown_state` with `writeState: "none"` — the session holds no
`D1_BACKFILL_DATABASE_ID`, so no live read is claimed), no migration applied, no flag, Task or
Access change, no forced run. Repository base: `origin/main`
`c39d9dddaccb8b3da7190cd07dc518709a30761a` (merged into the candidate branch before delivery).
Card: [AIR-813](https://trello.com/c/ZxwBAs6T). Contract: [ADR 0244](../../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md)
decisions 4, 8 and 9. Plan: [catalog-enrichment-universal-apply.md](../../runbooks/catalog-enrichment-universal-apply.md).

## Predecessor basis and its limits

The worked candidate reads 70 to 71. Migration 0069 was applied to production D1 `iptv` on
8 Dec 2026 at about 09:40 UTC under its own exact owner L3 GO, with the committed state proven by
a fresh status readback in the [0069 apply evidence](air-850-0069-apply-2026-12-08.md) (merged
to `main` as PR #1360; the reconcile commit `e8812651` records the independent acceptance). This
candidate was first prepared as 0070 behind v69; while it was in review, AIR-794 merged its own
numbered package as 0070 (Events history import, window `--window v69`), so on merge-refresh this
package was renumbered behind it to 0071 (window `--window v70`, guard predecessor v70 in the
repository chain) — the queue position itself remains the Controller's to confirm at admission.
Migration 0070 was itself applied to production on 8 Dec 2026 at about 12:39 UTC (evidence merged
as PR #1374), so the live predecessor at delivery is v70 by that readback.
The executor session could not re-read the live schema itself (above), so **admission must re-read
the live predecessor** (runbook admission step 1): if it has moved past v70 in the chain, guard,
bump, reference and pins are recomputed and re-reviewed. The number 0071 is provisional, not
reserved: the Controller confirms or re-pins it at admission.

## What was prepared

The staged AIR-811 carrier predated 0065: its rebuilt inbox CHECK listed only the Film kinds plus
`present`, so applying it over the actual predecessor would have dropped `person_admitted` and
`person_changed` from the CHECK — every later Person emitter insert would fail, and any live
Person inbox row would have refused the copy. The D5c derivation therefore unions the kinds. The
staged file has moved into `migrations/0071_catalog_enrichment_universal.sql` (8,063 bytes;
SHA-256 `44cf15968ffcf71a6f40ea11ac2fd96cc75ffdf7afe0b06505ecceddf5fe96d1`; Git blob
`6943ddea8d45f34855cfdfffd8fa2484ac7e36b4`): predecessor guard for v70, the carrier's 13 DDL
statements verbatim (kind CHECK unioned as above), the downgrade-trigger re-assertion and the
bump to 71 — 16 statements, the exact batch the operator sends. The existing window operator
gains its seventh manifest (`--window v70`, base-version name) with the generated reference
`scripts/d1-migration-window-v70-reference.json` (SHA-256
`58c83ac42f689db8ac8db021d9131502ff0d610b7a5f00d6ec18d1025b212dc4`); no earlier manifest is
rewritten. Manifest digest
`14528d2a6850ddc6dad0556f74c2a043e87ce5ee634d4bbbbd2a2415078eacbf`; operator digest at delivery
is recorded in the runbook pin table and is asserted verbatim there by the window test.

Preflight follows the owner decision A of 7 Dec 2026 (minimal serving check, no global
exclusion ritual): the operator itself judges the drain lease by real expiry on the
`catalog_enrichment` projection run and preserves an inbox/scope digest image across the
bookmark reread; the serving facts it cannot see (ordinary deployment record at 100% compatible
version; nonterminal Catalog Enrichment Workflow version_ids) enter as the expiring
`--serving-until` Controller attestation, beside the scoped `--quiet-until`. Only on a real
conflict does the apply stop and recheck after natural completion.

## Fixtures mapped to the card handoff

- **Real predecessor chain, populated Film+Person:** scratch databases built from the active
  chain to v70 explicitly (`migrated(70)`), seeded with two Films, one Person, activated rated
  and person scopes, member/state/Person-state rows, an active control row and one inbox row of
  every kind the predecessor admits (Film kinds, both Person kinds; pending, consumed and staged
  states, with attempts/errors/retries set).
- **Refusals leave the logical snapshot unchanged** (`.dump` before/after equality): wrong
  predecessor (v68), missing contract row, taken `universal_enabled` column, taken catch-up
  table name, taken carrier-trigger name, missing Person-state table, missing scope-disabled
  trigger, second apply, and a mid-file failure after the DDL inside one transaction (version
  stays 69, no column remains — the batch-atomicity mirror).
- **Exact object delta:** additions are exactly `catalog_enrichment_catchup`,
  `catalog_enrichment_catchup_no_delete`, `catalog_enrichment_catchup_transition` and
  `catalog_enrichment_film_present`; removals none; changed definitions exactly
  `enrichment_signal` (the union CHECK), `catalog_enrichment_control` (the new column) and
  `catalog_enrichment_scope_disabled` (the flag-gated replacement). Every pre-existing inbox,
  scope, member, state and Person-state row survives unchanged; the control row's
  state/generation/revision do not move and `universal_enabled` reads 0; the catch-up table is
  empty and no `present` row appears retroactively.
- **Post-apply behaviour on the rebuilt inbox:** a Film inserted afterwards emits its pending
  `present` carrier row in the same transaction; a Person inserted afterwards emits
  `person_admitted` (0065 emitter, person scope activated); a trusted Person external id re-arms
  the coalesced `person_changed` row; a Film anchor emitter re-arms its row; a bogus kind is
  refused by the rebuilt CHECK; the replaced scope-disabled trigger holds rows only while the
  flag is off; `readUniversal` reports `absent` on the populated predecessor and
  `present` (off, then on) after the apply.
- **Operator window:** pins and reference-regeneration equality, argument validation (quiet and
  serving proofs required for v70 only), read-only status (no lease id in any output), live-lease
  refusal by count, a `started` tick under an expired lease reported but not blocking (every
  drain effect is lease-fenced), the drifted-alternate acceptance at v70/v71 and nowhere broader,
  atomic/lost/readback failure classifications, intervening inbox write refused before the send,
  unrelated authority writes never stopping the window, and the runbook pin table asserted
  verbatim.
- **Consumer adaptations:** the staged consumers now read the numbered chain — the universal
  suite builds its before-image from the predecessor chain (v70) and its early-prefix template
  from the numbered DDL statements without the guard; workflow/producer templates are the chain
  head; legacy scoped assertions exclude the inert `present` carrier rows of seeded Films;
  positional control inserts became named-column inserts in the head-chain fixtures and the
  offline harness. The semantics suites themselves are unchanged in what they prove.

## Measured rebuild cost (offline, local scratch SQLite)

20,000 seeded inbox rows through the whole candidate (one transaction): measured **98 ms**,
**637 ms** and **706 ms** on three verification runs under varying parallel-executor load — treat
the spread as the measurement: order-of-magnitude only. The rebuild copies every inbox row, and
the live row count is observed at preflight. No write-count ceiling is derived from this
measurement: the production account is Workers Paid, and `rows_written` at apply time is an
observation, not a gate.

## Verification (focused, on the merged candidate tree)

- `tests/catalog-enrichment-universal-apply-candidate.mjs` — ok (above).
- `tests/d1-migration-window-v70.mjs` — ok.
- `tests/catalog-enrichment-universal.mjs` — ok.
- `tests/d1-migration-window-v68.mjs`, `tests/d1-migration-window-v67.mjs` — ok (unknown-window
  probes moved to `v99`; the v68 runbook keeps its apply-time operator digest and its test now
  asserts only the window-own pins).
- Adapted consumer suites — ok: workflow, producer, drain, store, plan, bootstrap, monitor,
  settings, event-publication-s2.
- `npm run build` — ok. Full-suite evidence: `npm run test:all` (DQS-capable sqlite3 first in
  PATH, `TEST_TIMEOUT_MS=1800000`) ran 197 files, then stopped starting new files after
  `canonical-producer-ledger.mjs` failed (`identity_restarts` undefined at its backfill
  assertion). The remaining classified core/split files (ok-set from the suite log subtracted,
  main-changed and branch-changed test files force-included) were then run directly on the final
  tree: 606 files, 4 failures, classified individually below. Exact-head CI remains the authority
  for every proven-locally-only failure:
  - `canonical-producer-ledger.mjs` — fails identically alone on a clean detached worktree at
    `origin/main` (`11f3180b`); untouched by this change and by the merged `main` delta.
  - `film-enrichment-d1-measurement.mjs` — fails identically alone at clean `origin/main`
    (`measure_state` reads back undefined under the local sqlite3 `-json` builds, both the DQS
    scratch build and Homebrew; the columns are added by the asserted-clean 0063 apply).
  - `film-history-work.mjs` — fails identically alone at clean `origin/main`: its RSS probe
    reads 0 Kb for both baseline and peak processes in this environment.
  - `migration-0054-retire-identity-assertion.mjs` — a real fixture gap of this change: its
    later-migrations table list did not yet name `catalog_enrichment_catchup`. Fixed by adding
    the table to that list; rerun alone — ok.
  - `local-dev-smoke.mjs` — failed in the parallel remainder run with an undici headers timeout
    under load average >100; alone rerun — ok (load flake).
  The non-functional suite (`npm run test:nonfunctional`, 38 classified files) ran 36 files with
  2 failures under load average >100 (`prediction-batch-validate` p95 bound; `film-person-reader`
  indexed-once bound) and stopped before 2 further files; all four files pass alone on the final
  tree — load flakes, classified individually.

## Not proven here / gates that remain

No live production fact is claimed. Before any numbered merge: Controller admission re-reads the
live predecessor (above), independent exact-HEAD review and CI, and the exact owner L3 GO binding
the runbook pins, target, scope and preflight conditions; the fresh serving version and
quiet/serving expiries are recorded after the post-merge delivery, immediately before the apply,
within that same authorization (review clarification of 8 Dec 2026).
After merge and post-merge CI/CD the Controller applies once, reads back (flag off, catch-up
empty, preservation image equal) and records dated apply evidence. Setting `universal_enabled`,
creating the catch-up row and running the pass remain D6 (AIR-814), a separate owner operation;
this apply enables no consumer.
