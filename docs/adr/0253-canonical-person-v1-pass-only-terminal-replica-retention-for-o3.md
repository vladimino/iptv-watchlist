# ADR 0253: A passing Canonical Person V1 may retain one immutable private terminal replica as the proof input of O3

**Status:** Accepted  
**Original decision date:** 2026-12-11  
**Recorded at:** 2026-12-11  
**Approval source:** [Product Owner final disposition, recorded by the Delivery Controller, 2026-12-11](https://github.com/vladimino/iptv-watchlist/pull/1451#issuecomment-7605750198): «принимаю», option C, after [independent design PASS](https://github.com/vladimino/iptv-watchlist/pull/1451#pullrequestreview-6290873824). Earlier [concept direction](https://trello.com/c/ETPLQq6T#comment-6b1b43c6a944eac3907dd262). No production GO.  
**Related work:** [AIR-763](https://trello.com/c/ETPLQq6T); [PR #1448](https://github.com/vladimino/iptv-watchlist/pull/1448) (baseline + causal delta runner, merged); [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) decisions 11 and 12  
**Supersedes:** None. Complements decision 11 steps 5 and 6 of ADR 0236; it changes no technical decision of that record.  
**Superseded by:** None

## Context

- V1 (read-only shadow parity on the live reconciled data) builds a local SQLite replica of the live rows, follows concurrent admissions through `canonical_revision` fences and re-reads only the closure of moved entities ([PR #1448](https://github.com/vladimino/iptv-watchlist/pull/1448)). The replica is deleted when the run ends (`--keep-replica` keeps it, but also keeps a failed or STOP run).
- O3 (ADR 0236 decision 11, step 6) flips the authority with a compare-and-swap on the revision watermark and the marker generation. Between a passing V1 and O3 ordinary writers keep admitting Films and Persons. A failed assertion means delta revalidation, not a full V1.
- The proof that survives today is digests: the Film proof (`filmProof`, per-Film projection digests) and, for Persons, digests of the revision set and counts. A Person unchanged at V1 time that moves later cannot be judged from digests: validating a changed closure needs the previously validated rows, facts and membership (competing claims held by other holders, O2 losslessness).
- Alternatives (concept review, owner direction 11 Dec 2026): **A** retain digests only: they say *which* closures changed but not the validated inputs needed to revalidate them. **B** a fresh full V1 immediately before O3: it stays bounded only by writer pace and keeps the convergence problem under ordinary writers. **C** retain the successful terminal replica. The Product Owner chose C. Alternatives are not redesigned here.

## Decision

1. **Retention is an explicit, separate, PASS-only mode of the existing V1 runner.** It is a new operator option; the existing `--keep-replica` and the default cleanup (the replica and work directory are deleted when the run ends, pass or stop) are unchanged. The mode publishes a reusable artifact only after **all** of: `passed=true` and every existing eligibility check, the report and its `evidenceSha256` persisted successfully, the finalized SQLite file closed (no WAL/journal sidecar; checkpointed and verified) and hashed. A non-pass, a STOP, a report failure, a hash failure or any retention failure leaves **no reusable artifact** and the replica is deleted as today.
2. **What is retained, and how it is bound (one acyclic construction).** The private artifact set is the finalized terminal replica file (immutable, `0400`, private operator location outside the repository, a fresh path, no overwrite, no symlinks in the path) and a **manifest**. Private proof inputs (the file, the full terminal Person and Film revision maps, the witness records) are kept apart from the **sanitized shared summaries** (digests, counts, the retention outcome), which are the only thing that reaches Trello, GitHub or shared reports; shared evidence never carries raw rows, paths or secrets. The binding is built in this order, with no hash that contains itself:
   1. the replica is finalized: closed, checkpointed, no WAL/journal sidecar, then hashed (`fileSha256`, size);
   2. the **manifest body** is built canonically from `fileSha256`, size, the full terminal revision maps, marker/authority and schema pins (schema objects, migration set, replica contract version), operator SHA-256 and tree, the O2 input file hashes (`baseline.json`, `facts.json`), the grounded-witness records digest and the scope (target, tables, contract versions); it holds **no** evidence digest;
   3. `manifestBodySha256` is computed over that body and is included in the evidence object that `evidenceSha256` hashes (the report's evidence therefore binds the manifest body);
   4. `evidenceSha256` is computed over the complete evidence object (as today; it does not hash the outer report);
   5. the **manifest envelope** is written last: the body, `manifestBodySha256` and `evidenceSha256` (a reference, not an input of either digest).
   **Verifier contract.** The verifier recomputes the file hash, the body digest and the envelope, and checks both directions against the **originally accepted private report**: the report's evidence names `manifestBodySha256`, and the envelope names that report's `evidenceSha256`. A self-consistent replacement of file, manifest and report together is not evidence of the accepted run: the report digest accepted by the Controller (recorded outside the artifact) is the anchor, and a mismatch, a missing member or an unknown version refuses.
   **Publication.** Everything is staged in a private staging directory and is non-consumable until the complete report and artifact are persisted. The commit step is a local staged-then-renamed protocol chosen in implementation (exclusive creation, rename of the finished members, the envelope renamed last as the marker of completeness); no atomicity across filesystems is required. A crash or partial publication leaves no envelope and therefore nothing reusable; a failed retention removes the staging directory and supplies no proof.
3. **One artifact for this transition, no permanent store.** At most one successful artifact is kept. It is deleted on O3 acceptance or abandonment by an authorized private cleanup; there is no scheduler, registry table, runtime store, flag, lock or new authority. The original file is never modified: every consumer works on a separate copy.
4. **O3 consumption contract (defined and verified offline here; O3 itself is not implemented by this record).** O3 verifies the artifact first (exact file digest, manifest seal and version, evidence binding, terminal binding, schema and consumer pins; a missing, tampered, mismatched or incompatible artifact is a safe refusal, never a silent repair), copies it to a **working copy**, reads a fresh fence, and computes the causal delta from the retained revision maps: new and changed Persons and Films, and retired ones (valid retirement or redirects and the removed dependent rows the writer contract allows), with the full affected keys (every holder of every touched key), credits and membership. It refreshes those closures into the working copy with the same `reconcileReplica` closure rules, validates them against the retained facts and O2 losslessness, performs live grounding on the validated watermark and only then runs the atomic compare-and-swap that ADR 0236 decision 11 requires (O3 is not implemented by this record). A previously present revision row that is missing or regressed still refuses, as the merged runner requires, and the existing digest-only freshness helper is not the O3 acceptance gate. A failed assertion means delta revalidation per ADR 0236, not a full V1 and not whole-catalog equality. Incompatible schema, consumer or contract pins refuse safely; the record promises no convergence under arbitrary writer load. **Amended by [ADR 0263](0263-o3-preflight-does-not-invalidate-v1-on-schema-contract-version.md)** (Accepted 2026-12-20, option C): the live authority-marker movement that refuses O3 consumption omits `schema_contract.version` from the invalidation pin; the recorded fence digest still includes it.
5. **Minimum implementation scope** (offline code, tests and documentation only): the PASS-only retention mode and manifest in `scripts/canonical-person-v1-parity.mjs`; an offline artifact verifier and working-copy/delta helper that reuse the merged runner, with no redesign; the tests listed under Consequences; the runbook, evidence and reference updates. No new runtime table, flag, lock, Worker route, MCP tool or Scheduled Task, and no change to writers.
6. **Not decided here:** the O3 cutover implementation, the retention location of any real run, a V1 rerun, any production read or write. Each needs its own exact owner approval.

## Alternatives considered

A (digests only) and B (fresh full V1 before O3) were screened in the AIR-763 concept review and rejected by the Product Owner in favour of C, for the reasons in Context. Retaining an unbound replica (`--keep-replica`) was rejected because it also keeps a failed run. No further alternative is proposed.

## Consequences

- O3 can revalidate exactly the changed closures against previously validated inputs, without a second full V1 and without an imposed writer pause or a multi-minute global quiescence. This is not a guarantee of convergence: O3 still needs a stable validated checkpoint and the final compare-and-swap.
- A private copy of catalog rows exists on an operator machine until O3 acceptance or abandonment; this is the accepted privacy trade-off, mitigated by `0400`, a private location, no sharing of rows or paths and mandatory deletion.
- Tests required (offline, no real data in fixtures): PASS, FAIL, STOP and report-persistence failure (no artifact; cleanup); private immutable copy and file digest; exact terminal binding; refusal of a tampered, missing, truncated, symlinked, overwritten or mismatched artifact and manifest; incompatible schema or contract pins; an offline O3-style working copy refreshed after admissions and cross-holder changes, equal to an independent live projection, with the original unchanged.
- Documentation affected: this record and the registry, the [canonical-person reconciliation runbook](../runbooks/canonical-person-reconciliation.md), the AIR-763 evidence record and the migration contract of [persistence and migration](../architecture/persistence-and-migration.md) as actually affected. No runtime topology change.

## Recovery and migration boundary

Reversible: delete the artifact; the production data, markers, schema, flags and Tasks are untouched by every step of this record. This ADR authorizes no operation. A V1 run with retention needs a separate exact owner GO naming commit, tree, operator SHA-256, paths and the retention location; O3 stays a separate operation.

## Evidence

- **Original decision:** concept direction on [AIR-763](https://trello.com/c/ETPLQq6T#comment-6b1b43c6a944eac3907dd262); [Final ADR acceptance, option C](https://github.com/vladimino/iptv-watchlist/pull/1451#issuecomment-7605750198), 2026-12-11.
- **Implementation:** none yet; the baseline runner is [PR #1448](https://github.com/vladimino/iptv-watchlist/pull/1448).
- **Dated verification:** not recorded.
- **Uncertainty:** whether an artifact of the real catalog size (about 56 thousand Person holders) is practical to copy and verify within one O3 window; to be measured offline on synthetic size, not on real data, before the exact GO.

## Follow-ups

AIR-763 (retention implementation authorized by this Accepted ADR); AIR-764 (O3, blocked, not started by this record).
