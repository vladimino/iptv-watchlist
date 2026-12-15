# AIR-948 CI-2: the 1.25x generation leaves the core path

15 Dec 2026. Offline. No production read or write. Built on `c5752a1a`.

`tests/generation-stage.mjs` keeps a 12-film, 40-candidate generation under an explicit 40-statement chunk cap. That case still checks legacy equality, a lost response, resume from the first chunk without a receipt, replay, a refused second commit, and a withheld publish that does not move the pointer.

The 1.25x cardinality (2,300 films, 27,749 candidates, real chunk caps) is `generation-stage-scaled` and runs only when `IPTV_TEST_SUITE=non-functional`. `tests/generation-stage-withheld.mjs` is the same cardinality for a withheld generation and is nightly as a whole.

Nightly, 15 Dec 2026 UTC, both exited 0:

- `generation-stage.mjs` 12:25:42–12:26:05. The scaled publish reported 90,147 rows, 96 chunks and 40,647,864 bytes.
- `generation-stage-withheld.mjs` 12:25:14–12:25:25.

Not in this slice: the other CI-2 files still named on the card, CI-3 and CI-4.
