# AIR-712: alias-current suppression, offline evidence (2026-11-29 UTC)

Offline only: no production read or write was made, and no live census was taken (no authorized read-only source in the executor session). Cases in `tests/prediction-recovery-intent.mjs` over the D1 stand-in:

| Case | Result |
| --- | --- |
| Current prediction under the Letterboxd id, queue key `tmdb_<n>` | not outstanding (failed before the change) |
| Conflicting letterboxd claim, redirect-source owner | stays outstanding under its own key |
| Unproven alias selected, then proven before submit | `already_current`, no second pointer |
| Stale queue naming a now-proven alias | not selected |
| Retired TMDB movie (ledger) | stays outstanding under its own key |
| Identity read over 206 ids | constant statements (at most 12), all ids answered |

Not covered offline: the opposite direction (prediction under `tmdb_<n>`, queue key lid), stale alias with a usable fingerprint (own-key plan unchanged by design), and a production-shaped catalogue size. The bounded L0 census (alias-only current predictions, dual pointers) remains open for the Controller.
