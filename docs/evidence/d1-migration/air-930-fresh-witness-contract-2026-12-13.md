# AIR-930 H3 fresh-witness operating contract: offline proof (2026-12-13)

Offline and synthetic only: no production read, write, rebase or H2 rerun. Owner decision: [AIR-930 comment of 13 Dec 2026](https://trello.com/c/QuhaihaU#comment-6b1dd2d4834b8eb9da21206b), after a sample of three approved items found one whose Film revision and title/year digest had moved since H2. Procedure and contract: [historical-inferred-claims runbook](../../runbooks/historical-inferred-claims.md).

## What changed

| Area | Result |
| --- | --- |
| Mode | `witnesses: 'pinned'` (default, unchanged) or `'fresh'`, only for `persisted_basis` without a year witness |
| Immutable pins | `filmId`, `basis`, `evidenceKey`, `sourceRoot`, `recordKey` must equal the approval |
| Witness pins | `filmRevision`, `factsDigest`, `linksEtag`, `recordEtag` are diagnostics: reported by name and count, never by value |
| Unchanged | fresh full plan PASS per item, atomic batch with the current revision/title/year/document witnesses, in-call replan with full comparison, `noReplay`, exact receipts, stable event, one-by-one bounded progress, at most 12 writes per invocation, final independent verify |
| Transport | `trackWrites` no longer exposes the `executeEntries` path added to the published binding on main (bound statements), which would bypass the uncertainty latch; this operator sends rendered statements only |

## Regressions (tests/historical-inferred-claim-fresh-witness.mjs, section 12; split out of tests/historical-inferred-claim.mjs by the AIR-930 CI recovery)

- Revision and facts moved: pinned stops with `drift`, fresh writes the same claim, evidence key and receipt; witness movement is aggregate field counts only.
- Document ETags moved with the mark unchanged pass; a removed pair, a changed mark, a late competitor and a late veto write nothing.
- Unknown mode, missing or malformed pins, a non-persisted basis and a year witness fail closed; a basis shift and a raw contradiction are refusals.
- Races between the fresh plan and the commit (revision, facts, source document, competitor) write nothing in fresh mode.
- The mode is bound to the progress record and cannot change on a resume; the operator transport has no bound-statement path and the uncertainty latch holds.
