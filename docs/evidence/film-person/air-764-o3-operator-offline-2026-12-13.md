# AIR-764: offline preparation of the Canonical Person O3 operator (atomic authority transition)

Dated record, 13 Dec 2026, **offline only**. No production read or write, no live refresh, no V1 rerun, no schema, flag, Task or data change. The retained V1 artifact of 12 Dec 2026 was not opened. **This record authorizes nothing**; every O3 command needs its own exact owner GO.

## What was built

`scripts/canonical-person-o3-production.mjs` is the dormant operator of [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) decision 11 steps 6–7, as amended by [ADR 0242](../../adr/0242-native-person-key-is-role-neutral-identity.md) (O3 flips one mode and creates no claim). It consumes the retained artifact of [ADR 0253](../../adr/0253-canonical-person-v1-pass-only-terminal-replica-retention-for-o3.md) through the existing `verifyRetained` / `openWorkingCopy` / `refreshWorkingCopy`. The procedure and stop list are in the [runbook](../../runbooks/canonical-person-reconciliation.md#the-o3-operator-air-764-preparation-dormant).

## Offline proofs (`tests/canonical-person-o3-production.mjs`)

Fixture: a scratch world reconciled by the real O2 operator (seed, preflight, run, saved state), then one PASS-only retained artifact published by the real V1 runner. Synthetic rows only.

- **Quiet world.** `--preflight` writes nothing to the live database (byte-identical file), and the delta is empty. Grounding is not repeated, because the retained V1 grounding stands. The O2 validation of the whole working copy is green. The retained original is byte-identical after every scenario.
- **Natural writes after V1.** A real `writeRecordEvidence` after the retained run is followed into the working copy and revalidated. Its holders and keys are replayed through S7 and grounded live. The cutover then flips `legacy/0` to `canonical/1`. The claim table and the revision fingerprint are byte-identical across the flip, so no claim is created and no revision moves. Replaying the same plan is refused by the CAS, and a new preflight refuses on a `canonical` authority.
- **After O3.** The 0058 second-owner refusal is live: a second owner of a claimed bridge-only key is refused for the whole batch, and nothing is written. Ordinary writes keep working on the new generation and derive their claims.
- **Rollback.** A stale generation is refused whole. The right generation returns to `legacy/2`, and the post-switch evidence rows and claim are byte-identical afterwards. After the rollback the second-owner refusal is off again.
- **Races.** A writer committing between the validated watermark and the cutover fails the batch whole (`o3_cas_failed`, authority unchanged); a new preflight follows the delta and then succeeds. A bump-less row change (a redirect insert) and a moved marker (the owner-review generation) also fail the CAS. An in-flight writer that read `legacy/0` and whose batch runs after the flip fails closed and writes nothing.
- **Refusals before any write.**
  - Artifact and pins: a wrong accepted evidence anchor, or a wrong approved tree.
  - Delta size: a delta over the witness cap.
  - Plan integrity: a tampered plan (digest), a plan of other operator bytes, or a write command with the wrong operator pin.
  - Validation: a claim the derived map does not explain, written past the writers (`o3_validation_failed`).
- **Consumer readiness.** The real registry blocks the cutover (`o3_consumers_not_ready`). It is pinned against the code: the S7 reader's only runtime importer is the dormant O4 Person Enrichment lane, and no read route imports it.

## Open before an exact production GO

1. **Consumer readiness, a product and architecture decision.** ADR 0236 says O3 activates writers *and readers*. Today no user-facing Person read switches to the canonical model on the mode. The flip would enforce claims, but the read authority would stay legacy. The registry therefore refuses the cutover until this is resolved: wiring the read path is a separate change, or the owner explicitly scopes O3 to writers and enforcement.
2. **Window measurement.** The ADR 0253 uncertainty (copy and verify of a real-size artifact within one O3 window) is covered by the AIR-763 synthetic measurement. Preflight time on a real delta is not measured.
3. **The exact GO.** It names the commit, tree, `operatorSha256`, the retained directory, the accepted evidence anchor, the O2 state directory, the work and plan paths, and separately the cutover with its plan digest.

## Documentation impact

[Reconciliation runbook](../../runbooks/canonical-person-reconciliation.md) (new O3 section), [Canonical Person reference](../../reference/domain/canonical-person.md) (activation boundary), this record and both evidence indexes. No schema, ADR or Mermaid change.
