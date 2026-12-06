# Predictions migration-control contract: change journal and reversible legacy closure (ADR 0245 decision 16, node P18)

Status: **contract and dormant consumer; nothing is applied, enabled or activated.** Delivered by [AIR-834](https://trello.com/c/efleulCT) after two independent reviews of PR 1289. It supersedes the [change capture](prediction-change-capture.md) design, whose decision that no marker is needed was withdrawn: G1, G2 and G3 there are proven prerequisites. The old scan-based `catchUp` is **historical**, not an operative step. Offline proof: `tests/prediction-migration-control.mjs`, against `CONTRACT_DDL` in `src/prediction-migration-control.js` (a fixture, **not a migration**) on the real schema. This is offline evidence, not production conformance.

## The shared contract

| Object | Content | Rule |
| --- | --- | --- |
| `prediction_migration_control` (one row) | `state` `open`/`fenced`, `journal_active`, `activated_seq`, baselines of the three stream counters, `fence_epoch`, `new_commits` | Every instrumented old writer checks `state='open'` as the **first statement of its own batch** (CAS on `prediction_domain_cas`, `ok CHECK =1`); a **missing row counts 0 and refuses**. `DELETE` is refused by trigger; the singleton key forbids re-insert; the activation fields are frozen once active. |
| `prediction_change_commit` | `commit_id` PK, `stream`, `generation`, `group_digest`, `event_count`, UNIQUE `(stream, generation)` | Inserted **before** the source mutation in the same batch. A replayed or colliding commit aborts the batch before the source write can run twice. After an abort, `classifyReplay` decides: equal group digest = equivalent replay; anything else (changed payload, other commit claiming the generation) = conflict, refused. |
| `prediction_change_journal` | `seq` (AUTOINCREMENT, monotonic), `commit_id`, `family`, `event_key`, `kind`, `evidence_digest`, `evidence_json` | The events of the group and one closing `commit` marker, after the mutation, same batch. **All-or-nothing**: a group is complete only with its marker; `event_count` is checked against it. |

**Typed events** (`EVENT_TYPES`): every family names the immutable evidence a producer must persist **atomically at commit**, never reconstruct: fingerprint (`filmId, hash, schema, prompt, generatedAt, producedBy, binding`), pointer, lineage (`replacedAt, version, binding, rotatedOut`), retry or hold, recovery intent, stage (with `drained`), manifest, profile, deletion. A missing field or family is refused. `event_key` is the digest of the evidence, so two identical-content generations differ by their provenance and stay two occurrences. History before activation is honestly unknown and is not fabricated; uncommitted R2 sidecars are never journaled because only the commit batch writes.

**Closure states, reversible until the irreversible boundary** (ADR 0245 decision 16): `fence` (`open`→`fenced`, `fence_epoch`+1) refuses all instrumented writers; `reopen` (`fenced`→`open`, `fence_epoch`+1) is allowed **only while `new_commits=0`**, so a failed final parity does not strand the serving legacy authority, and the epoch invalidates every earlier completion token; the first new-authority commit (`new_commits`+1) makes the closure irreversible by trigger. The journal stays continuous across a reopen. Each transition is followed by a CAS that fails the batch if it did not happen.

## What the consumer proves

| Review finding | Answer | Test |
| --- | --- | --- |
| Journal must preserve committed evidence | typed immutable evidence and exact binding in the journal; commit-level idempotency before mutation; exact replay equivalence; conflicting replay refused; atomic group | 1 |
| False exactness / lost cursor | checkpoint advances only with a **durable ledger acknowledgement** of the same pass identity and exactly the page's last `seq`; pages hold complete commit groups; a forged checkpoint is not exact; resume continues from the ledger; ack ahead of the journal, foreign ack and re-activation are refused | 2, 3 |
| Coverage by `COUNT DISTINCT` | exact **generation interval** per stream (`verified+1, +2, …`, no gap, uniqueness by constraint), group completeness, **incremental** with a caller checkpoint and a bounded indexed range per call; streams use their own counters | 4 |
| Final fence compared proxies | the fence compares exact facts: marker row (state, activation, epoch, `new_commits=0`), aux and domain **mode** and counters, recovery revision, journal high-water, the held stage rows and **active intents by payload**, and the addressed Films' identity rows (film, redirect, canonical revision, external-id claims: the rows of `film-aggregate-resolver`'s identity snapshot). Equal-cardinality changes, a merge with no prediction generation, a moved epoch and a moved journal each refuse the flip **in the same batch** | 5, 7 |
| Terminal closure before the flip | reversible fence, irreversible only after the first new commit; late writer under the fence writes nothing and loses nothing | 5 |
| Unbounded work | journal pages bounded; parity is a two-sided bounded merge (≤2×limit rows per call, enforced page size, safe horizon), a **separate fenced proof**, never a recurring sweep; `generationDelta` is not part of any proof | 2, 8 |

**What P11 must pass to the fence.** `completion` returns a token only if: the pass identity matches the activation; the journal is active; the marker is `fenced` with no new-authority commit; the ledger's durable acknowledgement equals the journal high-water; incremental coverage is complete; and P11 supplies a **final parity** result (`finalParity.done`, with its digest) from `boundedParityPage` over the material baseline. A drained journal alone is not final parity. The addressed Film set for the identity facts is the set final parity touched (at most 200 per call).

## Limits stated plainly (not proven here)

- **A writer that never moves its counter and carries no guard** is not detectable by coverage. Closing that hole is an S2 acceptance criterion: every old writer path (main submit/run, retry settle, queue rebuild, profile, aux, recovery) is instrumented and an audit test enumerates them from source; until S2 exists this is a contract, not a proof. The fence then guarantees refusal only for instrumented writers; an **uninstrumented old build** is refused by the widened domain/aux/recovery mode (S1), which the old code already treats as unavailable (proven for any non-`d1` mode in `prediction-change-capture.mjs`).
- The identity facts are the existing keyed rows; if the Film card exposes an authoritative identity revision (X1), the fence reuses it instead.
- Manifest, run, source and outbox writes are covered through the `aux` stream commits; their per-family payload events are S2's to define under `EVENT_TYPES`.

## Delivery split (cards for the Coordinator)

| Card | Scope | Depends on | Gate |
| --- | --- | --- | --- |
| S1 | Inert schema: control row, commit and journal tables, triggers, mode widening; apply-ready migration and contract tests | none | schema apply is a separate L2 operation |
| S2 | Inert writer integration: guard first, commit head before the mutation, events last, in every old writer | S1 | deploys inert while `journal_active=0` |
| P18 | This consumer; Done only after the S1 and S2 contracts are verified against this page | none (parallel) | dormant |
| ENABLE | Authorized schema apply and journal enable with read-back, **before the first P8 snapshot** | S1, S2 | separate L2 operations; a prerequisite of P8, **not** of P18 Done |
| P11 | Fence and closure, reversible until the first new-authority commit | P18, ENABLE | L3 |
| RETIRE | Retire journal, control table and guards | P11 | P12/P13 after acceptance |

Rollback: before the irreversible boundary `reopen` restores the legacy authority with a new epoch; after it, the ADR 0245 rollback boundary applies; a code rollback reverts no data. A missed or uninstrumented writer fails closed through the coverage gap or the widened mode.
