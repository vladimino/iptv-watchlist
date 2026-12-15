# AIR-948 CI-3: film admission retained, v58 checkpoint images reused

15 Dec 2026. Offline. No production read or write. Admission numbers below are from `d8d41a45`. The v58 before/after runs are on `af0f3d7e`.

`film-admission-unified.mjs` stays unchanged and in core. It builds one sqlite from the migration texts and copies it for each case (63 copies). The template took 714 ms and the 63 copies took 193 ms. The file ran 18:38:00–18:39:05 UTC and exited 0 (65 s). That remainder is the admission contracts: SQL assertions and forged plans, both orders, cross-scheme reservation, races, fencing, a lost reply, an expired or late writer, proof, refusal and diagnostics. No further cache work.

`d1-migration-window-v58.mjs` stays in core. Replaying `migrated()` for versions 57 through 67 summed to 3.7 s. That figure is raw schema replay. It is not the operator setup. `worldAt` previously copied the populated predecessor at 58 and ran the operator through every earlier checkpoint. Ten calls (three at 60, one at 64, six at 66) are 30 checkpoint invocations. Those prefixes are the same normal chain the canonical 58→67 proof already accepts.

The file now copies the image of that proof at 60, 64 and 66 and opens a fresh stand-in for each later case. The accepted-alternate path, the pins, the populated predecessor, the A–E guards, refusal, rollback and both receipt kinds stay. On `af0f3d7e` the file exited 0 in 52 s before that change and in 30 s after it. These are direct file times, not a CI critical path. The historical core weight 133 is larger than either run.

Not in this slice: the remaining CI-3 families and CI-4.
