# AIR-764: offline preparation of the Canonical Person O3 operator (atomic authority transition)

Dated record, 13 Dec 2026, **offline only**, revised the same day after the Controller review of PR #1493 (four P1 findings). No production read or write, no live refresh, no V1 rerun, no schema, flag, Task or data change. The retained V1 artifact of 12 Dec 2026 was not opened. **This record authorizes nothing**; every O3 command needs its own exact owner GO.

## What was built

`scripts/canonical-person-o3-production.mjs` is the dormant operator of [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) decision 11 steps 6–7, as amended by [ADR 0242](../../adr/0242-native-person-key-is-role-neutral-identity.md) (O3 flips one mode and creates no claim). It consumes the retained artifact of [ADR 0253](../../adr/0253-canonical-person-v1-pass-only-terminal-replica-retention-for-o3.md) through the existing `verifyRetained` / `openWorkingCopy` / `refreshWorkingCopy`. The procedure and stop list are in the [runbook](../../runbooks/canonical-person-reconciliation.md#the-o3-operator-air-764-preparation-dormant).

## Offline proofs (`tests/canonical-person-o3-production.mjs`, core suite, about 10 s)

Fixture: a scratch world reconciled by the real O2 operator (seed, preflight, run, saved state), then one PASS-only retained artifact published by the real V1 runner. Synthetic rows only.

- **Bound inputs (review P1.1).**
  - O2 state: a validly shaped substituted baseline, an emptied `facts.json` and a moved baseline watermark each refuse with `o3_o2_state_mismatch`. Only the authority read reaches the live binding (no fence, no refresh), and through `execute` no plan file is published.
  - Executable: preflight and every write need the operator digest, the tree and a clean worktree, using the V1 git probe. A plan carries its tree and is refused from another one (`o3_plan_tree_mismatch`).
- **Closure and parity (review P1.2).**
  - Closure: built from the copy before **and** after each refresh. A credit removal that moves only the Film revision is named by the old side alone, and the holder enters the closure. A key that becomes competing has no claim before or after, yet it is probed and grounded together with both holders.
  - Reader comparison: every closure holder is replayed and every closure key resolved by the real S7 reader, and both are compared by the S8 `compareParity`. Each of these refuses with `o3_parity_failed` even when live and local would agree: a wrong filmography (`filmography_missing_film`), a cut page (`reader_records_partial`), a wrong key resolution (`key_resolution_mismatch`).
  - Grounding must be complete (observed = attempted, no failure).
- **Rollback representations (review P1.3).** After the flip, the runtime writers `mutatePerson` and `mutateFilm` write one row in each of the six representations:
  - legacy `person_external_id`, `person_alias`, `film_person_credit`;
  - shadow `person_record_external_id`, `person_record_alias`, `film_person_credit_record`.

  After the rollback all six are unchanged, and the legacy reader `readPersons` serves the new external ID, alias and credit. The shadow-only writers (`writeRecordEvidence`, merge/split, owner key-row commands) have no legacy projection. The test pins that in `src` they are reachable only through the O4 Person Enrichment lane.
- **Envelope (review P1.4).**
  - Budget: an approved logical-statement budget is mandatory and enforced at the binding before each statement, with the refresh following the same budget. There is no entity cap: a legitimate delta with 73 keys and 79 grounding calls is processed whole.
  - Budget stops: the same delta under 40 statements stops with `o3_budget_exhausted` before the 41st. Writes that keep arriving inside the refresh end in a cost stop, never in a plan or an integrity finding.
  - CAS: the count+sum fingerprint rests on the revision-writer invariant. The test scans `src`, `migrations` and the production `scripts` (replica/synthetic files excluded by name) and finds only `INSERT … VALUES (…,1,…) ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1`: no delete, update or replace.
- **Cutover, races, rollback (unchanged).**
  - Flip: `legacy/0` becomes `canonical/1`, with the claim table and the revision fingerprint byte-identical. A replayed plan is refused by the CAS; a new preflight refuses on `canonical`.
  - Enforcement: after the flip, the 0058 second-owner refusal is live, and the whole batch is refused.
  - Rollback: a stale generation is refused whole; the right generation returns to `legacy/2`.
  - Races: a writer between the watermark and the flip fails the CAS (`o3_cas_failed`), and a new preflight then succeeds. A bump-less row change and a moved marker also fail the CAS. An in-flight writer that read `legacy/0` fails closed after the flip.
  - Other refusals: anchor, approved pins, plan digest, plan operator, plan without a tree, operator pin, and `o3_validation_failed`.
- **The retained original** is byte-identical after every scenario.

### Measured logical production statements (synthetic world, printed by the test)

| Delta since the retained V1 | Closure holders / keys | Grounding calls | Statements |
| --- | --- | --- | --- |
| none | 0 / 0 | 0 | 52 |
| one evidence write | 1 / 2 | 5 | 150 |
| 14 writes, 70 new keys on one holder | 1 / 73 | 79 | 760 |

The fixed part is the fences and the reconcile reads. Each grounding call costs roughly what the V1 estimate (`READER_REQUESTS`) gives per reader call. These are synthetic figures and **not** a production budget: the GO sizes the envelope from a live estimate of the actual delta in its window.

## Findings for the Controller

1. **Consumer readiness is accepted scope that is not yet implemented.** ADR 0236 decisions 9 and 11.6 switch the canonical Person readers at O3: the Finds actor/director filter and the watchlist grid behind redirects. No read path reads by mode yet. The registry refuses the cutover until a separate narrow implementation PR under AIR-764 wires them, with old IDs/redirects, a stable API, canonical membership and role semantics, read-only GET and generation/rollback tests. Flipping the boolean alone never makes the registry ready.
2. **Historical observation, superseded for O3 on 2026-12-14.** At the time of this record a credit removed through `mutateFilm` after O2 made O3 preflight fail with `lossless_facts` before closure. The Product Owner then decided that this historical difference does not stop O3 ([AIR-764](https://trello.com/c/wrfVmBBM#comment-6b20695d0b4e13d632b1777a)). The observation above is unchanged as history. O2 `--validate` still reports the same check. O3 preflight no longer stops on it, and it does not write the missing row.
3. **Window measurement.** The ADR 0253 copy/verify uncertainty is covered by the AIR-763 synthetic measurement. Each refresh round adds one local copy of the working file (the "before" side of the closure). The preflight time on a real delta is not measured.
4. **The exact GO.** It names:
   - the commit, tree and `operatorSha256`, and the statement budget;
   - the retained directory and the accepted evidence anchor;
   - the O2 state directory, and the work and plan paths;
   - live confirmation that the O4 lane scope is off;
   - separately, the cutover with its plan digest.

## Documentation impact

[Reconciliation runbook](../../runbooks/canonical-person-reconciliation.md) (O3 section), [Canonical Person reference](../../reference/domain/canonical-person.md) (activation boundary), this record and both evidence indexes. No schema, ADR or Mermaid change.
