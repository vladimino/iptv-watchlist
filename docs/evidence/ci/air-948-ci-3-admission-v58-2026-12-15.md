# AIR-948 CI-3: film admission and the v58 window, measured and retained

15 Dec 2026. Offline. No production read or write. Built on `d8d41a45`.

Both files stay in core. The wall time is the unique safety work, not a repeated migration rehearsal. No second cache was added. Open pull requests that touch Film or admission were not edited.

`film-admission-unified.mjs` already builds one sqlite from the migration texts and copies it for each case (63 copies). On this machine the template took 714 ms and the 63 copies took 193 ms. The file then ran 18:38:00–18:39:05 UTC and exited 0 (65 s). That remainder is the admission contracts: SQL assertions and forged plans, both orders, cross-scheme reservation, races, fencing, a lost reply, an expired or late writer, proof, refusal and diagnostics.

`d1-migration-window-v58.mjs` calls `migrated()` for versions 57 through 67. Those eleven replays summed to 3.7 s (232 ms at 57, 217 ms at 58, then 223–501 ms through 67). One chain at 58 took 213 ms. The populated predecessor is built once and copied. The file then ran immediately after the admission file and exited 0 (52 s). That remainder is the window contracts: exact pins, the populated predecessor, per-file and checkpoint A–E guards, the accepted alternate, refusal and rollback, structural and acceptance receipts, unknown and recovery.

A shorter file is not available by moving one of those contracts out of core. The historical core weights (167 and 133) are larger than these direct runs; the split above is what this machine measured, not a CI critical path.

Not in this slice: the remaining CI-3 families and CI-4.
