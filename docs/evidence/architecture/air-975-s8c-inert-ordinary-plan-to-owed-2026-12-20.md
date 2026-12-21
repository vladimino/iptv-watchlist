# AIR-975 S8c: inert ordinary-plan-to-owed (no activation)

20 Dec 2026, offline, on the real migration chain. No production read or write. The Producer is not switched; the Worker and `runProducerWorkflow` do not import the owed stage. Live `applyEpgUnits` and `epgReplan` are unchanged and still mint an absent Film.

Card: https://trello.com/c/N5U8HWb9. Builds on [AIR-953 S8b](air-953-s8b-owed-admission-producer-integration-2026-12-16.md) and the [AIR-954 gate package](air-954-s8c-producer-switch-gate-2026-12-16.md) (AIR-954 no longer owns the switch). The inert envelope is in the [owed admission runbook](../../runbooks/canonical-producer-owed-admission.md).

## Method

`tests/canonical-producer-owed-integration.mjs` drives `runEpgProducerPass` with `beforePassComplete: owedAdmissionGate(...)` and `retainOwn: retainOwedUnit(...)`. The fence is injected only through `params.appliers.film`, which stamps `requireExisting: true` on each non-release unit before calling the real `applyEpgUnits`. Production `applyEpgUnits` is not edited.

## Finding

The S8b stage added every live `film_facts` target to `liveTargets` and the resume classifier recognised only the owed digest. With a fenced ordinary plan, a listed ownerless movie left a live ordinary `film_person_precondition` result that the stage neither selected nor resumed.

`owedAdmissionGate` now converts that unit in place through the existing `handoffOwed` (different digest → `source_changed` + owed insert), recovers the admission owner, and resumes the owed facts. An existing Film, an unresolved raw lid, and an EPG-only ownerless movie stay out.

## Offline results (sqlite stand-in, real migration chain)

- Listed Discovery movie on the EPG plan, injected `requireExisting`: ordinary refusal, owed unit, Film admitted, facts applied once, no `film_admission` receipt.
- Sibling Film that already exists: ordinary plan applies; no owed conversion.
- EPG-only ownerless movie (not listed, not Discovery): ordinary `film_person_precondition` remains; `isOwedUnit` is false; no Film minted.
- Listed Watchlist movie with no owner: ordinary refusal becomes an open owed unit; no Film minted.
- Unresolved raw lid: no unit.
- Inert pin unchanged: `canonical-producer-workflow.js` still does not import the stage.

## Out of this delivery (AIR-975 operation GO, not this PR)

Live `requireExisting` on `applyEpgUnits` and `epgReplan`; `retryEpgProducerResultsFenced` calling the stage; workflow `beforePassComplete` = drain then `owedAdmissionGate` plus `retainOwn`. Those remain one reviewed unit with the fence; this PR must not land them.
