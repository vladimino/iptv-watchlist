# AIR-975 S8c: inert owed-gate wiring (no activation)

20 Dec 2026, offline, on the real migration chain. No production read or write. The Producer is not switched; the Worker and `runProducerWorkflow` do not import the owed stage. Live `applyEpgUnits` and `epgReplan` still mint an absent Film unless a caller passes `requireExisting`. Live `retryEpgProducerResultsFenced` does not pass `beforeDue`, `retainOwn` or the stamp.

Card: https://trello.com/c/N5U8HWb9. Builds on [inert ordinary-plan-to-owed](air-975-s8c-inert-ordinary-plan-to-owed-2026-12-20.md), [AIR-953 S8b](air-953-s8b-owed-admission-producer-integration-2026-12-16.md) and the [AIR-954 gate package](air-954-s8c-producer-switch-gate-2026-12-16.md). The inert envelope is in the [owed admission runbook](../../runbooks/canonical-producer-owed-admission.md).

## Method

`tests/canonical-epg-producer.mjs` section 11 drives the real `applyEpgUnits` / `epgReplan` / `fenceEpgFilmFacts`. `tests/canonical-producer-owed-integration.mjs` drives `runEpgProducerPass` through `composeOwedPass` and `applyOptions.requireExisting`, and `retryEpgProducerResults` through `owedRetryBindings`.

## Finding

The remaining inert seams are now in the repository:

- `applyEpgUnits({requireExisting:true})` and `epgReplan` when the plan carries that flag stamp `requireExisting` on a non-release unit; a missing Film is refused before any receipt; an existing Film is still written; a release is not stamped; `filmFactsDigest` is unchanged so an old receipt still matches. Default apply/replan still mint.
- `reconcileEpg` / `reconcileEpgRun` copy the flag onto the Film plan so replay uses the same stamp.
- `retryEpgProducerResults` optional `beforeDue` (needs `sourceGeneration`) runs before ordinary due; optional `retainOwn` skips owed units from due supersede (`left_plan`).
- `composeOwedPass` is ordinary receipt drain first, then the owed gate, plus `retainOwn`. `owedRetryBindings` is the retry pair. `watchlistSourceIds` is the sealed-snapshot listed list.

Live `runProducerWorkflow` still uses the drain-only `beforePassComplete`. Live `retryEpgProducerResultsFenced` still does not spread the bindings or the stamp.

## Offline results (sqlite stand-in, real migration chain)

- Default `applyEpgUnits` mints; `requireExisting:true` refuses a missing Film with `film_person_precondition` and no receipt; an existing Film is written; digest of a stamped input equals the unstamped input.
- Listed missing-owner EPG plan through `applyOptions.requireExisting`: ordinary refusal, owed unit, Film admitted, facts applied once; sibling with a Film stays ordinary; EPG-only stays an ordinary refusal; unresolved lid out.
- Retry without `retainOwn`: owed unit outside the current plan is superseded `left_plan`. With `owedRetryBindings`: stage runs first; the owed unit stays open.
- Inert pin: Worker, Discovery sweep and driver do not import the stage or the handoff; workflow does not import the stage or name `owedAdmissionGate`; live fenced retry source does not mention `beforeDue`, `retainOwn` or `requireExisting`.

## Out of this delivery (operation GO, not this PR)

Live wiring of `composeOwedPass` into `runProducerWorkflow`, live spread of `owedRetryBindings` and `applyOptions.requireExisting` into `retryEpgProducerResultsFenced`, and passing the stamp on the live EPG apply/reconcile path. No flags, Tasks, Access, forced runs or D1/R2 writes.
