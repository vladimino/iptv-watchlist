# ADR 0263: O3 `--preflight` does not invalidate an accepted V1 solely because `schema_contract.version` moved

**Status:** Accepted  
**Original decision date:** 2026-12-20  
**Recorded at:** 2026-12-20  
**Approval source:** [Product Owner Accepted option C, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/1748#issuecomment-7884170730) (20 Dec 2026 10:24 Europe/Madrid)  
**Related work:** [AIR-764](https://trello.com/c/wrfVmBBM); [PR #1748](https://github.com/vladimino/iptv-watchlist/pull/1748); [ADR 0253](0253-canonical-person-v1-pass-only-terminal-replica-retention-for-o3.md); [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) decision 11  
**Supersedes:** None. It **amends** only the live invalidation pin of ADR 0253 decision 4 (O3 consumption: authority-marker movement that refuses `retained_authority_moved`) as listed in decision 5.  
**Superseded by:** None

## Context

O3 `--preflight` verifies a retained PASS-only V1 replica, copies it, and follows the causal delta since the terminal fence (`refreshWorkingCopy` / `fenceDiff` / `reconcileReplica`). The fence still reads five singleton rows, including `schema_contract` (`SELECT id,version`). The recorded `markersDigest` hashes those rows.

A later unrelated numbered migration raises `schema_contract.version` (live diagnostic 83→86) without touching Person schema objects or any authority marker. `verifyRetained` already treats Person-relevant schema objects as the schema invalidation pin and records the whole numbered chain identity and schema version without using them to refuse. The O3 refresh path still hashed `schema_contract.version` into the same digest it used as the authority-movement pin, so `--preflight` refused `retained_authority_moved` solely because that version moved.

That is the same product defect as the retained-artifact pin: an accepted V1 must not be invalidated by an unrelated numbered migration. Person authority mode/generation and the other real authority markers must still refuse. Recapture, `--cutover` and production writes are out of scope.

## Decision

1. **Recorded fence versus invalidation pin.** `MARKER_SQL` still selects `schema_contract.id, version`. The recorded fence `markersDigest` still hashes the full marker rows, so a retained replica continues to bind the version it saw (artifact integrity / `checkReplicaAgainstManifest`). Invalidation (`fenceDiff.markersMoved`, `retained_authority_moved`, `reconcileReplica` authority stop) uses a pin that **omits** `schema_contract.version` and only that field.

2. **What still refuses.** Byte inequality of the pinned rows still refuses:
   - `canonical_person_authority`: `id`, `mode`, `generation`, `updated_at`;
   - `film_person_authority`: `id`, `mode`, `cutover`, `generation`;
   - `film_person_baseline`: `id`, `state`, `reference`, `updated_at`;
   - `owner_review_authority`: `id`, `mode`, `generation`, `writes`;
   - `schema_contract`: `id` (row presence), never `version`.

   A Person-relevant schema object change continues to refuse through the existing `verifyRetained` objects digest, not through this pin.

3. **Unrelated numbered migrations.** A later migration that only raises `schema_contract.version` does not refuse O3 `--preflight` and does not force a V1 recapture.

4. **Not decided / unchanged.** The O3 cutover compare-and-swap, rollback, consumer readiness, production reads or writes, a V1 recapture, and `--cutover` are unchanged and unauthorized by this record. Dropping `version` from `MARKER_SQL` is rejected: existing artifacts recompute `markersDigest` from the stored marker rows including version.

5. **Clause amended (effective on Acceptance).** ADR 0253 decision 4: the live authority-marker movement that refuses O3 consumption is the pin in decision 2, not equality of the recorded `markersDigest` that includes `schema_contract.version`. Replica-versus-manifest `markersDigest` equality (artifact integrity) is unchanged.

## Alternatives considered

- **A — Drop `schema_contract` from `MARKER_SQL`.** Rejected: existing retained artifacts recompute `markersDigest` over the captured rows including version; omitting the read would break that integrity check.
- **B — Pin only `canonical_person_authority`.** Rejected: Film/Person marker, baseline and owner-review generation are real authority; omitting them would accept a moved domain that O3 must still refuse.
- **C (selected) — Keep the recorded digest; omit only `schema_contract.version` from the invalidation pin.** Matches the `verifyRetained` objects-digest pin: record the whole-chain version, do not invalidate on it.

## Consequences

- O3 `--preflight` can plan against an accepted V1 after unrelated numbered migrations (for example Predictions shadow tables) when Person objects and the pinned authority rows are unchanged.
- A real Person, Film/Person, baseline or owner marker movement still fail-closed.
- Tests must prove both the non-refusal (version-only bump) and the refusals (each pinned marker family), including an O3 `--preflight` plan on a live copy whose `schema_contract.version` is raised.

## Recovery and migration boundary

Reversible: revert the operator pin. Production data, markers, schema, flags and Tasks are untouched. This ADR authorizes no production operation, no V1 recapture and no `--cutover`.

## Evidence

- **Original decision:** Product Owner Accepted option C on 2026-12-20 10:24 Europe/Madrid ([Approval source](https://github.com/vladimino/iptv-watchlist/pull/1748#issuecomment-7884170730)). Implementation GO 09:52 Europe/Madrid on [AIR-764](https://trello.com/c/wrfVmBBM) (same product intent as the retained-artifact pin).
- **Implementation:** [PR #1748](https://github.com/vladimino/iptv-watchlist/pull/1748) (offline operator, tests, docs).
- **Dated verification:** not recorded (offline tests only; no production read or write).
- **Uncertainty:** none for the pin split. Live 83→86 is diagnostic context, not an authorized observation in this record.

## Follow-ups

O3 `--preflight` against production remains a separately authorized operation.
