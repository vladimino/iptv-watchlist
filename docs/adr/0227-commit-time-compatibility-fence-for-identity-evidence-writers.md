# ADR 0227: The scoped commits of the three identity evidence writers are fenced in the database by a single-use witness, so an incompatible invocation cannot commit them

**Status:** Proposed  
**Original decision date:** not decided (the concept direction below is not an acceptance of this record)  
**Recorded at:** 2026-11-29  
**Approval source:** not yet. Concept direction only: [Product Owner approval of concept A, 29 Nov 2026 00:32 Madrid](https://github.com/vladimino/iptv-watchlist/pull/1108#issuecomment-7247501279), after the [independent concept review](https://github.com/vladimino/iptv-watchlist/pull/1108#pullrequestreview-6100275099). Acceptance needs an independent review of this text and an ADR-specific owner disposition.  
**Related work:** [AIR-622](https://trello.com/c/cOVFfEYd) (E3b), [AIR-617](https://trello.com/c/IfAZDYDj) (E2a), [AIR-619](https://trello.com/c/eXzl5TI8) (E2c), [AIR-618](https://trello.com/c/4RqJUcyf) (E2b), [concept brief](../evidence/identity-evidence/air-622-commit-time-fence-concept-2026-11-28.md), [activation package](../evidence/identity-evidence/air-622-writer-activation-package-2026-11-28.md)  
**Supersedes:** None. It amends [ADR 0215](0215-identity-evidence-full-model.md) decision 4 (the drain step) only, and only if accepted.  
**Superseded by:** None

## Context

ADR 0215 decision 4 claims per-key coverage for a "drained, unbroken" `on` interval and proves the drain by showing no older version can still commit. The activation preparation of 28 Nov 2026 showed that this absence is **not attainable**: a Workers HTTP request has no wall-time bound while its client is connected, telemetry is written at completion, Workflow `version_id` is not shown to be the executing version, and neither the Discovery lease (90 s, `LEASE_TTL_MS`, no recorded version) nor the generation fence (re-read at commit) identifies the version that commits. An old invocation can start before a deployment, acquire or renew a lease afterwards and commit an eligible domain change **with no evidence row**, inside a claimed interval. Only the database sees every commit. D1 `batch` is atomic and serial, and a trigger that raises aborts the whole batch.

Current code (read at `origin/main`, 29 Nov 2026): each compatible writer already appends the conditional insert and a commit-time assertion (`domainEvidenceStatements`, `bridgeEvidenceStatements`); the assertion fails a compatible batch whose row is missing. An old batch has neither, so nothing stops it.

## Decision

**Option A, approved as concept direction by the owner:** a database-enforced commit-time compatibility fence for exactly the scoped mutation paths below, preserving ADR 0215's per-key eligible-commit coverage guarantee. Option C (a weaker coverage claim) is not pursued.

**1. The witness (non-reusable, effect-bound).** A new insert-only table `identity_evidence_commit_witness` with `witness_key` (primary key; a hash of writer, operation, effect key and the batch request id), `writer`, `operation`, `effect_key`, `control_generation` (the generation of the writer's control row read for this plan), `mode` (`evidence` or `exempt`) and, for `exempt`, `exempt_reason` in a closed set (`ineligible`, `rootless`, `no_op`, `duplicate`). A compatible batch inserts its witness **first**, and deletes it in its **last** statement. Because a D1 batch is one transaction, the witness exists only inside the transaction that wrote it: it cannot be seen by any other batch, and a failed batch rolls it back. No witness survives a committed or a failed batch, so none can authorize a later incompatible mutation (to be proved by the red/green tests, not assumed). No queue, no ledger: the table is empty outside a transaction.

**2. The trigger invariant.** For each scoped mutation shape, a `BEFORE` trigger raises when the writer is `pending` or `on` unless a witness exists with this exact `effect_key` and `operation` and `control_generation` equal to the writer's current generation; if its `mode` is `evidence`, the evidence row with the planned semantic identity must also exist (the existing `SAME` predicate). A mutation whose compatible plan is legitimately without evidence carries an `exempt` witness with its closed reason; the existing rules stay: no invented evidence, no root inferred, a valid duplicate is a no-op and still carries its witness. While a writer is `off` or absent, the triggers are inert. The Worker plan remains authoritative on **eligibility** (the exact ADR 0215 transition and check predicate); the trigger enforces only "a compatible plan decided this mutation", not the predicate, which avoids a second copy of it in SQL.

**3. Scoped paths (and nothing else).**
- E2a `discovery_decision`: the decision write on the document path (`writeDecisions`) and the chunk path (`writeDecisionDelta`): the `discovery_decision_history` insert and the `discovery_decision` change that records a new decision hash.
- E2c `discovery_owner`: `commitOwnerWrite`: the decision CAS and the `discovery_intent` transition `running` to `receipt` that carries an identity effect.
- E2b `claim_alias_bridge`: the claim unit's insert, update or delete of a `film_external_id` row with scheme `letterboxd_lid` on a `film:tmdb:` Film. The trigger is bound to that shape and does not block other canonical claim, merge, retirement or `film_external_id` writes. The old rooted claim and the legitimate rootless claim share one SQL shape; the witness, not the shape, tells them apart (`evidence` for a rooted claim, `exempt/rootless` for a rootless one), and an old-code claim of either kind has no witness and is refused while the writer is `pending` or `on`.
- Every SQL path of these shapes is covered (insert, update, delete, replay); the test plan enumerates them. Alternate writers that reach the same tables (the owner backfill, the import, a repair path) are either given a witness mode or shown not to touch the shape; no path is left unclassified.

**4. What an aborted old batch leaves.** Discovery: `writeDecisions` opens a multi-batch `discovery_transfer` (`loading`) before flushing. An old batch refused by a trigger rolls back only itself, and the transfer is left as the existing failure paths leave it today (`discovery_incomplete` and the existing lease expiry and re-open behaviour); the delivery must **prove by test** that this state recovers with the next compatible run, with no manual reset, no lease reset and no producer pause, and that a refused old batch cannot strand a lease or transfer indefinitely. If the proof fails, the delivery adds a bounded natural recovery in the compatible path rather than a manual step.

**5. Resource bound.** The witness adds 2 statements per scoped batch (insert, delete) and one trigger evaluation per scoped row. The delivery measures the statement count against the current caps (`MUTATION_STATEMENT_CAP` 60 on the canonical path, `SLICE_STATEMENT_CAP` 48 on the producer slice, the Discovery per-batch counts) and the extra rows read and written per batch, and reports them as measurements; a cap that would be exceeded is a design defect to fix, not a number to relax.

**6. Delivery, migration and activation order.**
- One forward migration (the next schema version) adds the witness table and the triggers, **inert while the writer is `off`**; it changes no behaviour and is applied only by a separate owner-approved L3 operation. A trigger or schema defect is repaired by a further forward migration; **removal of the fence is itself a separately authorized forward migration**.
- Compatible code (witness-emitting writers) is deployed **before** any writer is `pending`. After the apply, the exact trigger and schema readback is recorded, then `pending` and `on` follow the existing compare-and-swap operator.
- The old drain gates 2 and 3 (instance attribution, in-flight invocation absence) are **replaced as the enforcement** by this invariant for these scoped writers. Deployed-content verification stays, for **liveness** only (the compatible code that emits witnesses is actually serving), and historical deployment attribution is not represented as the enforcement mechanism. A fresh compatible deployment at 100% is checked at `activate`; a pre-fence version serving a scoped commit is refused by the database, not detected afterwards.
- AIR-622 imports family (b) after E2a and E2c are `on`. E2b is independent of it and of this ordering: no dependency from E3b to E2b is introduced.

**7. Activation, rollback and break.** A code rollback to a version without witnesses while a writer is `pending` or `on` is **refused by the fence for its scoped commits** (they abort, nothing is silently uncovered). Orderly path: `deactivate` first (state `off` makes the triggers inert), then roll back. **Does a rollback break coverage if the fence stays enforced?** No: a refused commit writes neither the domain change nor an uncovered one, so the interval has no silent gap; the cost is availability of those scoped writes until `deactivate` or a forward fix. If the fence is removed (separately authorized forward migration) while a writer is `on`, coverage ends at that moment and is recorded as a `break` from the removal time, exactly as a rollback break is recorded today. Accepted per-key semantics of ADR 0215 ("no qualifying evidence recorded", never "not checked") are unchanged.

**Not decided:** the exact migration number and trigger SQL, the production apply, activation, any GO, or the second-stage import.

## Alternatives considered

- **B, fence only the shared Discovery fence statement:** does not cover E2b and still needs a migration.
- **C, no fence, weaker claim (coverage from the first fenced commit per key):** changes the accepted guarantee; not pursued by owner direction.
- **D, executing-version logging or tagging:** not enforcement; an old request can predate any tag.
- **Literal `EXISTS` on a historical evidence key (the first form of A):** rejected by the review: the same semantic key may legitimately already exist, and it cannot tell evidence-required from legitimate rootless, ineligible or no-op paths.

## Consequences

The absence-of-old-invocations proof, which cannot be produced, becomes a database invariant that holds for any invocation regardless of start time, lease or version. Costs: one migration, three reordered writers, two statements per scoped batch, a witness protocol to maintain, and a rollback that must go through `deactivate`. Risks: a missed mutation path (mitigated by the enumerated path test and the unclassified-path rule), trigger read amplification (measured), and a stranded Discovery transfer (proved or fixed before delivery).

## Recovery and migration boundary

Reversible: code (while `off`), the writer state (`deactivate`, `break`). Forward-only: the migration; the fence is removed only by a separately authorized forward migration. This ADR authorizes nothing: no implementation merge, migration apply, activation, capture, import, producer pause, lease reset, flag or Task.

## Evidence

- **Original decision:** pending (concept direction only, see Approval source).
- **Implementation:** none.
- **Dated verification:** the [activation package](../evidence/identity-evidence/air-622-writer-activation-package-2026-11-28.md) negative findings of 28 Nov 2026 and the [concept brief](../evidence/identity-evidence/air-622-commit-time-fence-concept-2026-11-28.md).
- **Uncertainty:** whether an aborted old batch recovers a `loading` transfer with no manual step (a required test), the statement and trigger overhead (to be measured), and the exact set of alternate writers per table (the delivery enumerates them).

## Delivery split and documentation

1. **Offline delivery (one PR, atomic):** migration file, witness helper, the three reordered writers, trigger and schema tests, red/green tests below, resource measurement, documentation. No apply.
   - Red/green: an old-shape batch against `pending` and `on` aborts and leaves no row, transfer or lease change (red); the compatible batch commits with its evidence (green); each exempt reason commits with its witness and no evidence; a replayed witness key cannot authorize another mutation; a failed batch leaves no witness; `off` commits as today; a witness with a stale `control_generation` is refused; the other canonical claim, merge and retirement paths are unaffected; `deactivate` then a rollback-shaped batch commits.
2. **Production apply (separate L3):** the migration with exact trigger and schema readback.
3. **Activation (separate L3 GO):** the existing serial operator stages, with deployment-content liveness check.

Documentation to change with delivery: [`docs/reference/data/d1-schema.md`](../reference/data/d1-schema.md) (table and triggers), [`docs/reference/domain/film-person.md`](../reference/domain/film-person.md) (writer contract), [`docs/runbooks/identity-evidence-writer-activation.md`](../runbooks/identity-evidence-writer-activation.md) and [`docs/runbooks/discovery-ledger.md`](../runbooks/discovery-ledger.md) (recovery, rollback), [`docs/architecture/film-person-lifecycle.md`](../architecture/film-person-lifecycle.md) and [`docs/architecture/persistence-and-migration.md`](../architecture/persistence-and-migration.md) (diagrams), and the ADR 0215 decision 4 amendment.

## Follow-ups

Offline delivery card, production apply card and activation card, to be created on the Trello board by the Coordinator after the owner's ADR disposition.
