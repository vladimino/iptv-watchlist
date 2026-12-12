# Historical inferred claims: H2/H3 executable contract

**Status:** dormant contract (AIR-930, H1; [ADR 0255](../adr/0255-historical-inferred-letterboxd-tmdb-pairs-are-accepted-by-a-versioned-rule-as-inferred-trusted-claims.md), Accepted 2026-12-12). Merging H1 authorizes no production read or write. H2 (dry run) and H3 (apply) are **stages of the same AIR-930 delivery**, not separately approved cards; H3 needs its own explicit owner GO (separate from the H1 merge and from AIR-902) and the L2/L3 gates of [authorization](../process/authorization-and-escalation.md).

## What runs

`scripts/historical-inferred-runner.mjs` drives `src/historical-inferred-claim.js` with two modes. It holds no credential: the authorized executor supplies either `--binding production` (the existing strict, bounded production adapter `openProductionBinding` of `scripts/letterboxd-claim-historical-production.mjs`, credentials from the executor's own environment) or `--env-module` (exporting `createEnv()` and optionally `candidates`, for offline proof). The private files stay outside GitHub, fixtures and logs: the ORIGINAL AIR-902 Personal baseline **bundle** (`{manifest, documents}`, never re-made) with the canonical manifest digest the owner-reviewed H2 pins (`--expected-bundle-digest`) and optionally the retained raw inputs `--raw-by-record {factKey:{name,year}}`, the **pin** `{freezeDigest, frozenAt, ruleDigest, bundleDigest}`, the **authority** pins `{filmPersonGeneration, schemaVersion, ownerReviewGeneration, ownerReviewWrites}` and the executable git SHA. Output is aggregate-only (counts, digests); the per-item detail goes to a private `--detail-out` file.

## One approval, one manifest

1. **H2: build (read only).** `--mode build --bundle --expected-bundle-digest --pin --authority --executable --manifest-out` verifies the bundle (complete manifest, every section pin, canonical manifest digest) and extracts the cohort deterministically from its pinned records and links (`freezeFromBundle`); pairs that compete inside the freeze are conflicts before any selection, and a pair that exists now but not in the bundle at the cutoff is never in the cohort. The executable SHA is checked against `git rev-parse HEAD` at build and again at execute, verifies **every** entry against the retained Ratings link index and fact record, plans each pair and writes ONE immutable private **manifest**: stable per-item keys plus the exact pins of each item (Film, basis, evidence key, source root, link-index and record etags, Film revision, facts digest), the rule digest, executable SHA, authority pins and freeze digest, and a manifest digest. Nothing is written to D1.
2. **H3: execute (after the explicit H3 GO).** `--mode execute --manifest --expected-manifest-digest <digest> --confirm-go --request-id <id> [--limit N]` re-verifies the digest, rule, executable and live authority, walks the **same manifest**, classifies each item by its exact stored state (claim with this provenance + evidence key + in-force accepted row + applied receipt = `done`), and writes at most `--limit` (max `HISTORICAL_RUN_CAP`, 12) items **per invocation**. The cap is an invocation bound, not a cohort cap: further invocations resume the same approval and recognize earlier items exactly; they never rewrite them.
3. **Drift.** Each write carries the item's approved pins (`expect`). Any difference in the fresh plan is a `drift` refusal before the batch; a batch whose precondition moved (generation, source documents, Film facts or revision, a late competitor or veto) fails whole as `moved_during_commit`: no claim, no evidence row. The run **stops**, reports the item, and writes nothing further. There is no silent replan; a new manifest and a new approval are the recovery.
4. **Unknown outcome.** A lost response or unsettled receipt is `unknown` until the next invocation reads the exact state; the runner never retries it (`noReplay`).
5. **Accounting.** `total = done + writtenNow + pending + unknown + drift`; `remaining` is reported, never dropped. Replay of a complete manifest writes nothing and creates no receipt.
6. **Stop conditions.** Authority not `d1`/`open`, a moved generation, an unreadable source, any non-`pass` verdict at write time, an unknown outcome, a failed readback.

## The two bases

`recomputed` needs the retained raw export name and year, the Film's stored original title and year, a normalized-name and exact-year match and a **complete** candidate index (`catalogCandidates` or the executor's own) in which the approved target is present and the only candidate. The answer carries the bounded witness it was read under (count and title checksums of the Films of that stored year; Film revisions are deliberately not part of it, so applying one claim never invalidates the other approved items); the planner re-reads it, it is an item pin, and the batch asserts it, so a late same-title Film fails closed. Otherwise `persisted_basis` stands on the persisted matcher provenance of the exact pair, and a missing raw name or year is **not** required. An available raw input that contradicts the Film is a `conflict` (`raw_contradicts_match`); an available raw input with an unavailable or incomplete candidate index is `not_proved` — never a fallback to `persisted_basis`. The source root digests differ per basis and the claim provenance records which basis stood.

## Private handoff with the AIR-902 executor

Privately and never on GitHub: the freeze manifest and cutoff, the retained raw inputs where they exist, and the executable SHA. `persisted_basis` does not require raw name or year. The executor returns aggregate counts and the digests; the H3 GO references the manifest digest, executable SHA and authority pins of the owner-reviewed H2 output.

## Correction

`correctHistoricalInferredClaim` is explicit and owner-gated: exact Film, pair, accepted-row key and an owner-approved reference. Both branches run inside the same fenced unit and assert the exact claim, its provenance, the stored accepted row and the Film revision in the batch. When an independent authoritative proof stands, only the accepted row is withdrawn; a proof arriving after the plan fails the removal batch (the claim is never erased). Exact replay is a no-op, a wrong key is refused, every evidence row is retained and the exact retired pair is not reattached. The correct pair is attached to another Film by the ordinary Letterboxd claim route after Ratings repoints its retained pair.

## Provider limits

D1 refuses an expression tree deeper than 100. The recursive ledger reduction therefore never sits inside a guard wrapper: it is a hoisted statement of the batch (`claimLedger*Statement` in `src/claim-ledger-veto.js`), and the tests run every database access through the stand-in at `exprDepth: 100`.

## Provider evidence

`node scripts/air-930-historical-workerd.mjs` re-runs the writer, both correction branches and the Personal consumer unit on a disposable local workerd D1: [evidence](../evidence/d1-migration/air-930-historical-provider-proof-2026-12-12.md).

## Documentation impact

[Film/Person reference](../reference/domain/film-person.md), [lifecycle architecture](../architecture/film-person-lifecycle.md), [Letterboxd user facts](../reference/integrations/letterboxd-user-facts.md).
